import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  base64ToBytes,
  canonicalize as canonicalizeWorker,
  constantTimeEqual,
  hexToBytes,
  importPkcs8Ed25519,
  keyIdOfPkcs8Ed25519,
  signLicense,
  verifyPaddleSignature,
  webCryptoSigner,
} from "../../infra/license-issuance-worker/src/crypto.js";
import issuanceWorker, {
  _resetAlertThrottleForTests,
  _setAlertFetchTimeoutForTests,
  _setTrustedKeyIdsForTests,
  ADJ_ACTIONS,
  ADJ_STATUSES,
  ADJ_TYPES,
  alertThrottleKey,
  EVENT_TTL_S,
  type FailStage,
  handleIssuance,
  type IssuanceDeps,
  isAlertable,
  type KvNamespace,
  LICENSE_VERSION,
  licenseEmailText,
  NOTICE_TEXT,
  parsePriceIds,
  resendFromProblem,
  runDeliveryCheck,
  sandboxSigningAllowed,
  supportEmailProblem,
  supportEmailValue,
  TIMESTAMP_FUTURE_TOLERANCE_S,
  TIMESTAMP_PAST_TOLERANCE_S,
  TRUSTED_KEY_IDS,
  truncateUtf8,
  webhookRequest,
} from "../../infra/license-issuance-worker/src/worker.js";
import {
  handleUpdateRequest,
  LICENSE_HEADER,
} from "../../infra/license-update-worker/src/worker.js";
import type {
  LicenseEntitlement,
  LicenseMetadata,
} from "../../src/server/license/license-types.js";
import { buildKeyMap, keyIdForPublicKey } from "../../src/server/license/public-key.js";
import {
  _verifyAgainstForTests,
  canonicalize as canonicalizeServer,
} from "../../src/server/license/verifier.js";

// --- test crypto ------------------------------------------------------------
const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");

const signBytes = async (data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> =>
  new Uint8Array(crypto.sign(null, Buffer.from(data), privateKey));
const TEST_KEY_ID = keyIdForPublicKey(publicKey);
const TEST_KEYS_BY_ID = buildKeyMap([publicKey.export({ type: "spki", format: "pem" }).toString()]);

interface DecodedBlob {
  metadata: Record<string, unknown>;
  signature: string;
}

function decodeBlob(blob: string): DecodedBlob {
  return JSON.parse(Buffer.from(blob, "base64").toString("utf-8")) as DecodedBlob;
}

function blobVerifies(blob: string): boolean {
  try {
    _verifyAgainstForTests(blob, TEST_KEYS_BY_ID);
    return true;
  } catch {
    return false;
  }
}

// --- Paddle webhook signing --------------------------------------------------
// Same construction as @paddle/paddle-node-sdk 3.10.0 `NodeCrypto.computeHmac`:
// `createHmac('sha256', secret)` over `${ts}:${body}`, hex. The secret is the
// raw destination-secret string, not decoded.
const SECRET = "pdl_ntfset_01testsecret_abcdef";

function signPaddle(ts: string, body: string, secret = SECRET): string {
  return crypto.createHmac("sha256", secret).update(`${ts}:${body}`).digest("hex");
}

const NOW = 1_700_000_000_000;
const NOW_S = "1700000000";

interface ReqOpts {
  ts?: string;
  secret?: string;
  method?: string;
  sig?: string;
}

function makeRequest(body: string, opts: ReqOpts = {}): Request {
  const ts = opts.ts ?? NOW_S;
  const headers = new Headers();
  headers.set(
    "Paddle-Signature",
    opts.sig ?? `ts=${ts};h1=${signPaddle(ts, body, opts.secret ?? SECRET)}`,
  );
  const method = opts.method ?? "POST";
  return new Request("https://issuance.example/", {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : body,
  });
}

// --- in-memory KV + deps ------------------------------------------------------
function makeKv(): KvNamespace & {
  map: Map<string, string>;
  putOptions: Map<string, { expirationTtl?: number } | undefined>;
} {
  const map = new Map<string, string>();
  const putOptions = new Map<string, { expirationTtl?: number } | undefined>();
  return {
    map,
    putOptions,
    get: async (k) => map.get(k) ?? null,
    put: async (k, v, options) => {
      map.set(k, v);
      putOptions.set(k, options);
    },
    delete: async (k) => {
      map.delete(k);
    },
    list: async ({ prefix }) => ({
      keys: [...map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
    }),
  };
}

interface TestDeps extends IssuanceDeps {
  entitlementKv: ReturnType<typeof makeKv>;
  ledgerKv: ReturnType<typeof makeKv>;
  sendEmail: IssuanceDeps["sendEmail"] & ReturnType<typeof vi.fn>;
  lookupCustomer: IssuanceDeps["lookupCustomer"] & ReturnType<typeof vi.fn>;
  log: NonNullable<IssuanceDeps["log"]> & ReturnType<typeof vi.fn>;
}

const buyer = (email = "buyer@example.com") => vi.fn(async () => ({ ok: true as const, email }));

function baseDeps(overrides: Partial<IssuanceDeps> = {}): TestDeps {
  let counter = 0;
  const defaults = {
    webhookSecret: SECRET,
    signBytes,
    keyId: TEST_KEY_ID,
    entitlementKv: makeKv(),
    ledgerKv: makeKv(),
    sendEmail: vi.fn(async () => ({ ok: true })),
    isGrandfathered: () => false,
    hasGrandfathers: false,
    lookupCustomer: buyer(),
    priceIds: ["pri_test1"],
    isTest: false,
    now: () => NOW,
    newLicenseId: () => `lic-${++counter}`,
    log: vi.fn(),
  } satisfies IssuanceDeps;
  return { ...defaults, ...overrides } as TestDeps;
}

// --- payload fixtures ---------------------------------------------------------
let autoEvt = 0;
const nextEvt = () => `evt_auto${++autoEvt}`;

interface PaidOpts {
  eventId?: string;
  txnId?: string;
  customerId?: string | null;
  totals?: Record<string, unknown>;
  items?: unknown;
  status?: string;
}

const paidBody = (o: PaidOpts = {}) =>
  JSON.stringify({
    event_id: o.eventId ?? nextEvt(),
    event_type: "transaction.completed",
    occurred_at: "2026-10-17T00:00:00Z",
    notification_id: "ntf_x",
    data: {
      id: o.txnId ?? "txn_1",
      status: o.status ?? "completed",
      customer_id: o.customerId === undefined ? "ctm_1" : o.customerId,
      items: o.items ?? [{ price: { id: "pri_test1" }, quantity: 1 }],
      details: { totals: o.totals ?? { grand_total: "4500", total: "4500", balance: "0" } },
    },
  });

interface RefundOpts {
  eventId?: string;
  eventType?: string;
  adjId?: string;
  txnId?: string;
  action?: string;
  status?: string;
  type?: string;
  /** Passed through as `data.items` only when present, so the default body
   * stays an adjustment with no items. */
  items?: unknown;
  totals?: unknown;
}

const refundBody = (o: RefundOpts = {}) =>
  JSON.stringify({
    event_id: o.eventId ?? nextEvt(),
    event_type: o.eventType ?? "adjustment.created",
    occurred_at: "2026-10-17T00:00:00Z",
    data: {
      id: o.adjId ?? "adj_1",
      transaction_id: o.txnId ?? "txn_1",
      action: o.action ?? "refund",
      status: o.status ?? "approved",
      type: o.type ?? "full",
      ...(o.items === undefined ? {} : { items: o.items }),
      ...(o.totals === undefined ? {} : { totals: o.totals }),
    },
  });

interface LedgerRec {
  orderId: string;
  licenseId: string;
  email: string;
  type: string;
  createdAt: string;
  updateWindowEnd: string | null;
  emailSent: boolean;
  refunded: boolean;
  version?: string;
  lines?: number;
}

const ledgerRec = (deps: TestDeps, txnId = "txn_1", mode = "live"): LedgerRec =>
  JSON.parse(deps.ledgerKv.map.get(`order:${mode}:${txnId}`) as string) as LedgerRec;

function expectRevoked(deps: TestDeps, licenseId: string): void {
  expect(JSON.parse(deps.entitlementKv.map.get(licenseId) as string)).toEqual({
    updateWindowEnd: null,
    status: "revoked",
  });
}

function expectLive(deps: TestDeps, licenseId: string): void {
  expect(JSON.parse(deps.entitlementKv.map.get(licenseId) as string)).toEqual({
    updateWindowEnd: null,
    status: "personal",
    version: LICENSE_VERSION,
  });
}

const lastLog = (deps: TestDeps) => deps.log.mock.calls.at(-1)?.[0] as Record<string, unknown>;
const noticeKeys = (deps: TestDeps) =>
  [...deps.ledgerKv.map.keys()].filter((k) => k.startsWith("notice:"));

// ===========================================================================
describe("crypto: canonicalize parity with the server verifier", () => {
  const hostile = [
    { id: "u", name: "Jane 😀 Buyer", email: "a@b.co" },
    { id: "u", name: "é precomposed", email: "a@b.co" }, // U+00E9
    { id: "u", name: "é combining", email: "a@b.co" }, // e + U+0301 combining acute
    { id: "u", name: "lone \ud800 surrogate", email: "a@b.co" },
    { id: "u", name: 'quotes " and \\ backslash', email: "a@b.co" },
    JSON.parse('{"__proto__":1,"a":2,"z":3}'),
    { b: [3, 2, 1], a: { d: 4, c: 5 } },
  ];
  it("produces byte-identical output for hostile inputs", () => {
    for (const obj of hostile) {
      expect(canonicalizeWorker(obj)).toBe(canonicalizeServer(obj));
    }
  });
});

describe("crypto: constantTimeEqual", () => {
  it("matches equal inputs, rejects unequal and length-mismatched inputs without throwing", () => {
    const a = new Uint8Array([1, 2, 3]);
    expect(constantTimeEqual(a, new Uint8Array([1, 2, 3]))).toBe(true);
    expect(constantTimeEqual(a, new Uint8Array([1, 2, 4]))).toBe(false);
    expect(constantTimeEqual(a, new Uint8Array([1, 2]))).toBe(false);
    expect(constantTimeEqual(new Uint8Array(0), new Uint8Array(0))).toBe(true);
  });
});

describe("crypto: signLicense round-trips through the real verifier path", () => {
  it("a blob signed by the Worker verifies with the matching public key", async () => {
    // Typed as the on-device LicenseMetadata so a field drift in the Worker's
    // metadata shape is a compile error here, not a production activation
    // failure.
    const metadata: LicenseMetadata = {
      id: "lic-x",
      email: "buyer@example.com",
      type: "personal",
      createdAt: new Date(NOW).toISOString(),
      expiresAt: new Date(NOW).toISOString(),
      version: LICENSE_VERSION,
      keyId: TEST_KEY_ID,
    };
    const blob = await signLicense(metadata, signBytes);
    expect(blobVerifies(blob)).toBe(true);
    // tampering the metadata breaks verification
    const tampered = decodeBlob(blob);
    tampered.metadata.email = "attacker@evil.com";
    const tblob = Buffer.from(JSON.stringify(tampered)).toString("base64");
    expect(blobVerifies(tblob)).toBe(false);
  });
});

describe("crypto: production WebCrypto signing path", () => {
  // The other signing tests inject a Node-crypto signer; production signs via
  // importPkcs8Ed25519 + webCryptoSigner. Exercise that exact path (Node 22
  // WebCrypto supports Ed25519) so a PEM-strip or importKey regression can't
  // ship blobs the buyer's client rejects while the suite stays green.
  it("importPkcs8Ed25519 + webCryptoSigner produce a blob the real verifier accepts", async () => {
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    const key = await importPkcs8Ed25519(pem);
    const metadata: LicenseMetadata = {
      id: "lic-wc",
      email: "wc@example.com",
      type: "personal",
      createdAt: new Date(NOW).toISOString(),
      expiresAt: null,
      version: LICENSE_VERSION,
      keyId: await keyIdOfPkcs8Ed25519(pem),
    };
    const blob = await signLicense(metadata, webCryptoSigner(key));
    expect(blobVerifies(blob)).toBe(true);
  });

  it("rejects a malformed PEM (fails closed at import, not at sign time)", async () => {
    await expect(importPkcs8Ed25519("not a pem at all")).rejects.toThrow();
  });
});

describe("crypto: verifyPaddleSignature", () => {
  const body = '{"event_id":"evt_1"}';
  const good = signPaddle(NOW_S, body);
  const tolerance = { pastS: TIMESTAMP_PAST_TOLERANCE_S, futureS: TIMESTAMP_FUTURE_TOLERANCE_S };
  const v = (header: string | null, o: { body?: string; secret?: string; now?: number } = {}) =>
    verifyPaddleSignature(header, o.body ?? body, o.secret ?? SECRET, o.now ?? NOW, tolerance);

  it("accepts a vector computed exactly as the Paddle Node SDK computes it", async () => {
    // Hardcoded: secret, ts, body and h1 from the SDK's construction.
    const h1 = crypto
      .createHmac("sha256", "pdl_ntfset_vector")
      .update('1700000000:{"a":1}')
      .digest("hex");
    expect(
      await verifyPaddleSignature(`ts=1700000000;h1=${h1}`, '{"a":1}', "pdl_ntfset_vector", NOW, {
        pastS: 5,
        futureS: 5,
      }),
    ).toBe(true);
  });

  it("matches any of multiple h1 entries", async () => {
    expect(await v(`ts=${NOW_S};h1=${"0".repeat(64)};h1=${good}`)).toBe(true);
  });

  it("refuses more than 8 h1 entries even when one matches", async () => {
    const many = Array.from({ length: 8 }, () => `h1=${"0".repeat(64)}`).join(";");
    expect(await v(`ts=${NOW_S};${many};h1=${good}`)).toBe(false);
  });

  it("refuses non-hex, short and uppercase-mismatched h1, missing/duplicate/stale ts", async () => {
    expect(await v(`ts=${NOW_S};h1=zz${good.slice(2)}`)).toBe(false);
    expect(await v(`ts=${NOW_S};h1=${good.slice(0, 62)}`)).toBe(false);
    expect(await v(`h1=${good}`)).toBe(false);
    expect(await v(`ts=${NOW_S};ts=${NOW_S};h1=${good}`)).toBe(false);
    expect(await v(`ts=${NOW_S};h1=${good}`, { now: NOW - 600_000 })).toBe(false);
    expect(await v(`ts=12ab;h1=${good}`)).toBe(false);
    expect(await v(null)).toBe(false);
  });

  // The window is asymmetric (U1): a Paddle retry may carry its original `ts`
  // for up to 3 days, while nothing legitimate is dated ahead. Each case moves
  // the verifier's clock instead of re-signing, so `ts` and `h1` stay fixed.
  it("accepts a ts 3 days in the past (a late retry keeping its original ts)", async () => {
    expect(await v(`ts=${NOW_S};h1=${good}`, { now: NOW + 3 * 86_400_000 })).toBe(true);
  });

  it("refuses a ts older than the past tolerance", async () => {
    const tooOld = NOW + (TIMESTAMP_PAST_TOLERANCE_S + 1) * 1000;
    expect(await v(`ts=${NOW_S};h1=${good}`, { now: tooOld })).toBe(false);
    expect(await v(`ts=${NOW_S};h1=${good}`, { now: tooOld - 2000 })).toBe(true);
  });

  it("refuses a ts 301 s in the future and accepts one 299 s ahead", async () => {
    expect(await v(`ts=${NOW_S};h1=${good}`, { now: NOW - 301_000 })).toBe(false);
    expect(await v(`ts=${NOW_S};h1=${good}`, { now: NOW - 299_000 })).toBe(true);
  });

  it("the past tolerance expires before the completion marker a capture would meet", () => {
    // The marker is written at processing time P >= ts and lives until
    // P + EVENT_TTL_S, so a capture accepted at ts + window must be dead
    // before that marker is. An hour of margin covers clock skew.
    expect(TIMESTAMP_PAST_TOLERANCE_S).toBeLessThanOrEqual(EVENT_TTL_S - 3600);
    // And it must still cover Paddle's live retry span (3 days), or U1 returns.
    expect(TIMESTAMP_PAST_TOLERANCE_S).toBeGreaterThan(3 * 24 * 60 * 60);
    expect(TIMESTAMP_FUTURE_TOLERANCE_S).toBe(300);
  });

  it("a one-whitespace body tamper fails, and a base64-decoded secret fails", async () => {
    expect(await v(`ts=${NOW_S};h1=${good}`, { body: `${body} ` })).toBe(false);
    const decoded = Buffer.from(SECRET.replace(/^pdl_ntfset_/, ""), "base64").toString("latin1");
    expect(await v(`ts=${NOW_S};h1=${good}`, { secret: decoded })).toBe(false);
  });

  it("hexToBytes round-trips", () => {
    expect([...hexToBytes("00ff10")]).toEqual([0, 255, 16]);
    expect(() => hexToBytes("0")).toThrow();
  });
});

// ===========================================================================
describe("handleIssuance: transaction.completed happy path", () => {
  let deps: TestDeps;
  beforeEach(() => {
    deps = baseDeps();
  });

  it("mints, entitles, emails, indexes, and marks the event done", async () => {
    const res = await handleIssuance(makeRequest(paidBody({ eventId: "evt_1" })), deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const rec = ledgerRec(deps);
    expect(rec.type).toBe("personal");
    expect(rec.email).toBe("buyer@example.com");
    expect(rec.emailSent).toBe(true);
    expect(rec.updateWindowEnd).toBeNull();
    const expected: LicenseEntitlement = {
      updateWindowEnd: rec.updateWindowEnd,
      status: "personal",
      version: LICENSE_VERSION,
    };
    expect(JSON.parse(deps.entitlementKv.map.get(rec.licenseId) as string)).toEqual(expected);
    expect(deps.ledgerKv.map.get("evt:live:evt_1")).toBe("done");
    expect(deps.ledgerKv.putOptions.get("evt:live:evt_1")).toEqual({ expirationTtl: EVENT_TTL_S });
    expect(deps.ledgerKv.putOptions.get("order:live:txn_1")).toBeUndefined();
    expect(deps.ledgerKv.map.get(`txnlic:live:txn_1:${rec.licenseId}`)).toBe("");
    expect(deps.ledgerKv.putOptions.get(`txnlic:live:txn_1:${rec.licenseId}`)).toBeUndefined();
    expect(deps.lookupCustomer).toHaveBeenCalledExactlyOnceWith("ctm_1");
    const blob = deps.sendEmail.mock.calls[0][1] as string;
    expect(blobVerifies(blob)).toBe(true);
    expect(decodeBlob(blob).metadata.keyId).toBe(TEST_KEY_ID);
  });

  it("issued and adjustment events resolve the SAME ledger key (txnIdOf)", async () => {
    await handleIssuance(makeRequest(paidBody({ txnId: "txn_pair" })), deps);
    expect(deps.ledgerKv.map.get("order:live:txn_pair")).toBeDefined();
    await handleIssuance(makeRequest(refundBody({ adjId: "adj_pair", txnId: "txn_pair" })), deps);
    expect(lastLog(deps)).toEqual({ result: "revoked", ts: NOW / 1000 });
    expect(ledgerRec(deps, "txn_pair").refunded).toBe(true);
    expect(deps.ledgerKv.map.get("order:live:adj_pair")).toBeUndefined();
  });

  it("never returns the blob and logs only { result, ts } on success", async () => {
    const res = await handleIssuance(makeRequest(paidBody()), deps);
    const blob = deps.sendEmail.mock.calls[0][1] as string;
    expect(JSON.stringify(await res.json())).not.toContain(blob.slice(0, 20));
    for (const [entry] of deps.log.mock.calls) {
      expect(Object.keys(entry as object).sort()).toEqual(["result", "ts"]);
    }
  });

  it("grandfathered email → type grandfathered", async () => {
    deps = baseDeps({ isGrandfathered: (e) => e === "buyer@example.com", hasGrandfathers: true });
    await handleIssuance(makeRequest(paidBody({ txnId: "txn_gf" })), deps);
    expect(ledgerRec(deps, "txn_gf").type).toBe("grandfathered");
  });

  it("a maximum-length (254-char) email still produces a verifiable blob under the size cap", async () => {
    const longEmail = `${"x".repeat(254 - "@example.com".length)}@example.com`;
    expect(longEmail).toHaveLength(254);
    deps = baseDeps({ lookupCustomer: buyer(longEmail) });
    await handleIssuance(makeRequest(paidBody()), deps);
    const blob = deps.sendEmail.mock.calls[0][1] as string;
    expect(blobVerifies(blob)).toBe(true);
    expect(decodeBlob(blob).metadata.email).toBe(longEmail);
    expect(base64ToBytes(blob).length).toBeLessThan(4096);
  });

  it("mints metadata with no `name`, even when Paddle's customer record has one", async () => {
    // A license carries the email alone (docs/licensing-operations.md §0,
    // decision 2); the Paddle lookup may still return a name, and it is ignored.
    deps = baseDeps({
      lookupCustomer: vi.fn(async () => ({
        ok: true as const,
        email: "buyer@example.com",
        name: "Jane Buyer",
      })),
    });
    await handleIssuance(makeRequest(paidBody()), deps);
    const blob = deps.sendEmail.mock.calls[0][1] as string;
    expect(blobVerifies(blob)).toBe(true);
    expect(Object.keys(decodeBlob(blob).metadata).sort()).toEqual([
      "createdAt",
      "email",
      "expiresAt",
      "id",
      "keyId",
      "type",
      "version",
    ]);
    expect(ledgerRec(deps)).not.toHaveProperty("name");
  });

  it("two paidBody() calls without eventId get DIFFERENT event ids", () => {
    expect(JSON.parse(paidBody()).event_id).not.toBe(JSON.parse(paidBody()).event_id);
  });
});

describe("handleIssuance: idempotency & recovery", () => {
  it("short-circuits a fully-processed replay (same event_id) without re-minting", async () => {
    const deps = baseDeps();
    const body = paidBody({ eventId: "evt_1" });
    await handleIssuance(makeRequest(body), deps);
    const first = ledgerRec(deps).licenseId;
    const res2 = await handleIssuance(makeRequest(body), deps);
    expect(res2.status).toBe(200);
    expect(deps.sendEmail).toHaveBeenCalledOnce();
    expect(lastLog(deps)).toEqual({ result: "duplicate", ts: NOW / 1000 });
    expect(ledgerRec(deps).licenseId).toBe(first);
  });

  it("recovers a failed email on the retry (same event_id, not marked done)", async () => {
    let calls = 0;
    const sendEmail = vi.fn(async () => ({ ok: ++calls > 1 }));
    const deps = baseDeps({ sendEmail });
    const body = paidBody({ eventId: "evt_1" });
    const res1 = await handleIssuance(makeRequest(body), deps);
    expect(res1.status).toBe(500); // Paddle retries
    expect(deps.ledgerKv.map.get("evt:live:evt_1")).toBeUndefined();
    const res2 = await handleIssuance(makeRequest(body), deps);
    expect(res2.status).toBe(200);
    expect(ledgerRec(deps).emailSent).toBe(true);
    expect(deps.lookupCustomer).toHaveBeenCalledOnce(); // re-drive does no lookup
  });

  it("re-drives under a DIFFERENT event_id without re-minting", async () => {
    const deps = baseDeps();
    await handleIssuance(makeRequest(paidBody({ eventId: "evt_1" })), deps);
    const first = ledgerRec(deps).licenseId;
    const putSpy = vi.spyOn(deps.entitlementKv, "put");
    await handleIssuance(makeRequest(paidBody({ eventId: "evt_2" })), deps);
    expect(lastLog(deps)).toEqual({ result: "duplicate", ts: NOW / 1000 });
    expect(putSpy).toHaveBeenCalledExactlyOnceWith(first, expect.any(String));
  });

  it("a corrupt ledger record → retryable 500 tagged 'ledger'", async () => {
    const deps = baseDeps();
    deps.ledgerKv.map.set("order:live:txn_1", "{corrupt");
    const res = await handleIssuance(makeRequest(paidBody()), deps);
    expect(res.status).toBe(500);
    expect(lastLog(deps)).toEqual({ result: "error", ts: NOW / 1000, stage: "ledger" });
    expect(deps.sendEmail).not.toHaveBeenCalled();
  });

  // --- `version` in the ledger (ops §0, decision 3) ---------------------------
  const storedRecord = (extra: Record<string, unknown>) =>
    JSON.stringify({
      orderId: "txn_1",
      licenseId: "lic-old",
      email: "buyer@example.com",
      type: "personal",
      createdAt: new Date(NOW).toISOString(),
      updateWindowEnd: null,
      emailSent: false,
      refunded: false,
      ...extra,
    });

  it("LICENSE_VERSION has the shape the ledger accepts", () => {
    // A mint stores it and `isLedgerRecord` refuses any other shape, so a
    // version like "1.0.1" would turn every re-drive into a permanent
    // stage:"ledger" 500. Widen the ledger check first if this must change.
    expect(LICENSE_VERSION).toMatch(/^\d+\.\d+$/);
  });

  it("a mint stores the version it signed under", async () => {
    const deps = baseDeps();
    await handleIssuance(makeRequest(paidBody()), deps);
    expect(ledgerRec(deps).version).toBe(LICENSE_VERSION);
    const blob = deps.sendEmail.mock.calls[0][1] as string;
    expect(decodeBlob(blob).metadata.version).toBe(LICENSE_VERSION);
  });

  it("a legacy record with no version re-drives as 1.0 in both the blob and the entitlement", async () => {
    const deps = baseDeps();
    deps.ledgerKv.map.set("order:live:txn_1", storedRecord({}));
    await handleIssuance(makeRequest(paidBody()), deps);
    expect(lastLog(deps).result).toBe("duplicate");
    const blob = deps.sendEmail.mock.calls[0][1] as string;
    expect(blobVerifies(blob)).toBe(true);
    expect(decodeBlob(blob).metadata.version).toBe("1.0");
    expect(JSON.parse(deps.entitlementKv.map.get("lic-old") as string).version).toBe("1.0");
  });

  it("a re-drive signs the record's stored version, not today's LICENSE_VERSION", async () => {
    // Without this the re-sent blob would diverge from the one the buyer holds
    // the first time LICENSE_VERSION moves.
    const deps = baseDeps();
    deps.ledgerKv.map.set("order:live:txn_1", storedRecord({ version: "7.3" }));
    await handleIssuance(makeRequest(paidBody()), deps);
    const blob = deps.sendEmail.mock.calls[0][1] as string;
    expect(decodeBlob(blob).metadata.version).toBe("7.3");
    expect(JSON.parse(deps.entitlementKv.map.get("lic-old") as string).version).toBe("7.3");
  });

  it("an empty, malformed or non-string version is a corrupt record, never the default", async () => {
    // "1.0.1" and "1.0 " pin both regex anchors: a dropped `$` would pass them.
    for (const version of ["", "1", "v1.0", "1.0.1", "1.0 ", " 1.0", 1, null]) {
      const deps = baseDeps();
      deps.ledgerKv.map.set("order:live:txn_1", storedRecord({ version }));
      const res = await handleIssuance(makeRequest(paidBody()), deps);
      expect(res.status, JSON.stringify(version)).toBe(500);
      expect(lastLog(deps)).toEqual({ result: "error", ts: NOW / 1000, stage: "ledger" });
      expect(deps.sendEmail).not.toHaveBeenCalled();
    }
  });

  it("a failed email logs stage 'email' with the upstream status", async () => {
    const deps = baseDeps({ sendEmail: vi.fn(async () => ({ ok: false, status: 422 })) });
    await handleIssuance(makeRequest(paidBody()), deps);
    expect(lastLog(deps)).toEqual({ result: "error", ts: NOW / 1000, stage: "email", status: 422 });
  });
});

describe("handleIssuance: the default signature window (U1, #2341)", () => {
  // Default deps carry no `tolerance`, so this is the window production runs.
  const tsAt = (offsetS: number) => String(Number(NOW_S) + offsetS);
  const untouched = (deps: TestDeps) => {
    expect(deps.ledgerKv.map.size).toBe(0);
    expect(deps.entitlementKv.map.size).toBe(0);
    expect(deps.lookupCustomer).not.toHaveBeenCalled();
    expect(deps.sendEmail).not.toHaveBeenCalled();
  };

  it("accepts a delivery signed 3 days before the clock (a late retry)", async () => {
    const deps = baseDeps();
    const res = await handleIssuance(makeRequest(paidBody(), { ts: tsAt(-3 * 86_400) }), deps);
    expect(res.status).toBe(200);
    expect(lastLog(deps).result).toBe("issued");
  });

  it("refuses one 301 s ahead, and one past the past window, with no side effects", async () => {
    for (const offset of [301, -(TIMESTAMP_PAST_TOLERANCE_S + 1)]) {
      const deps = baseDeps();
      const res = await handleIssuance(makeRequest(paidBody(), { ts: tsAt(offset) }), deps);
      expect(res.status, String(offset)).toBe(401);
      expect(lastLog(deps).result).toBe("rejected");
      untouched(deps);
    }
    // Control: just inside each edge is accepted.
    for (const offset of [299, -(TIMESTAMP_PAST_TOLERANCE_S - 1)]) {
      const deps = baseDeps();
      const res = await handleIssuance(makeRequest(paidBody(), { ts: tsAt(offset) }), deps);
      expect(res.status, String(offset)).toBe(200);
    }
  });
});

describe("handleIssuance: issue() order of operations", () => {
  async function ledgered(deps: TestDeps) {
    await handleIssuance(makeRequest(paidBody({ eventId: "evt_first" })), deps);
    deps.lookupCustomer.mockClear();
  }

  it("a redelivered ledgered order with customer_id null is re-driven, no lookup", async () => {
    const deps = baseDeps();
    await ledgered(deps);
    const res = await handleIssuance(makeRequest(paidBody({ customerId: null })), deps);
    expect(res.status).toBe(200);
    expect(lastLog(deps)).toEqual({ result: "duplicate", ts: NOW / 1000 });
    expect(deps.lookupCustomer).not.toHaveBeenCalled();
  });

  it("a redelivered ledgered order whose price was removed is re-driven, no lookup", async () => {
    const deps = baseDeps();
    await ledgered(deps);
    deps.priceIds = ["pri_other"];
    await handleIssuance(makeRequest(paidBody()), deps);
    expect(lastLog(deps)).toEqual({ result: "duplicate", ts: NOW / 1000 });
    expect(deps.lookupCustomer).not.toHaveBeenCalled();
  });

  it("a new order with a foreign price, an empty cart, or a mixed cart is dropped", async () => {
    for (const items of [
      [{ price: { id: "pri_foreign" } }],
      [],
      [{ price: { id: "pri_test1" } }, { price: { id: "pri_foreign" } }],
    ]) {
      const deps = baseDeps();
      const res = await handleIssuance(makeRequest(paidBody({ items })), deps);
      expect(res.status).toBe(200);
      expect(lastLog(deps).result).toBe("dropped");
      expect(deps.lookupCustomer).not.toHaveBeenCalled();
    }
  });

  it("a FREE order with a foreign price is ignored: no record, no alert, no lookup", async () => {
    // Otherwise anyone holding the client token could drain the alert quota
    // with free checkouts of some other $0 price.
    const deps = baseDeps({ hasGrandfathers: true, isGrandfathered: () => true });
    const res = await handleIssuance(
      makeRequest(
        paidBody({
          eventId: "evt_ff",
          items: [{ price: { id: "pri_foreign" } }],
          totals: { grand_total: "0", total: "0" },
        }),
      ),
      deps,
    );
    expect(res.status).toBe(200);
    expect(lastLog(deps)).toEqual({ result: "ignored", ts: NOW / 1000 });
    expect(noticeKeys(deps)).toEqual([]);
    expect(deps.lookupCustomer).not.toHaveBeenCalled();
  });

  it("a sandbox Worker mints only for listed buyers; anyone else is ignored before minting", async () => {
    const listed = baseDeps({ sandboxBuyers: new Set(["buyer@example.com"]) });
    await handleIssuance(makeRequest(paidBody()), listed);
    expect(lastLog(listed)).toEqual({ result: "issued", ts: NOW / 1000 });

    const other = baseDeps({ sandboxBuyers: new Set(["bryan@example.com"]) });
    await handleIssuance(makeRequest(paidBody()), other);
    expect(lastLog(other)).toEqual({ result: "ignored", ts: NOW / 1000 });
    expect(other.ledgerKv.map.has("order:live:txn_1")).toBe(false);
    expect(other.sendEmail).not.toHaveBeenCalled();
  });

  it("status ≠ completed, a bad txn id, a bad customer id → dropped", async () => {
    for (const o of [
      { status: "paid" },
      { txnId: "ord_1" },
      { customerId: null },
      { customerId: "x" },
    ]) {
      const deps = baseDeps();
      await handleIssuance(makeRequest(paidBody(o)), deps);
      expect(lastLog(deps).result).toBe("dropped");
    }
  });

  it("a 100%-code order: grandfathered buyer → lookup then issued; anyone else → ignored", async () => {
    const free = { grand_total: "0", total: "0" };
    const gf = baseDeps({
      hasGrandfathers: true,
      isGrandfathered: (e) => e === "buyer@example.com",
    });
    await handleIssuance(makeRequest(paidBody({ totals: free })), gf);
    expect(gf.lookupCustomer).toHaveBeenCalledOnce();
    expect(lastLog(gf)).toEqual({ result: "issued", ts: NOW / 1000 });
    expect(ledgerRec(gf).type).toBe("grandfathered");

    const other = baseDeps({ hasGrandfathers: true, isGrandfathered: () => false });
    const body = paidBody({ eventId: "evt_free", totals: free });
    await handleIssuance(makeRequest(body), other);
    expect(other.lookupCustomer).toHaveBeenCalledOnce();
    expect(lastLog(other)).toEqual({
      result: "ignored",
      ts: NOW / 1000,
      notice: "free-unlisted",
      ref: "txn_1",
    });
    expect(other.ledgerKv.map.get("evt:live:evt_free")).toBeUndefined(); // not marked
  });

  it("a free order with an EMPTY grandfather list makes no lookup call", async () => {
    const deps = baseDeps({ hasGrandfathers: false });
    await handleIssuance(makeRequest(paidBody({ totals: { grand_total: "0", total: "0" } })), deps);
    expect(deps.lookupCustomer).not.toHaveBeenCalled();
    expect(lastLog(deps)).toEqual({
      result: "ignored",
      ts: NOW / 1000,
      notice: "free-list-empty",
      ref: "txn_1",
    });
  });

  it("free-order totals: '4500' issues, unparseable either field → dropped, never reads balance", async () => {
    const paid = baseDeps();
    await handleIssuance(
      makeRequest(paidBody({ totals: { grand_total: "4500", total: "4500", balance: "0" } })),
      paid,
    );
    expect(lastLog(paid).result).toBe("issued");
    for (const totals of [
      { grand_total: 4500, total: "4500" },
      { grand_total: "4500" },
      { grand_total: "45.00", total: "4500" },
      {},
    ]) {
      const deps = baseDeps();
      await handleIssuance(makeRequest(paidBody({ totals })), deps);
      expect(lastLog(deps).result).toBe("dropped");
    }
    // one positive → paid
    const mixed = baseDeps();
    await handleIssuance(
      makeRequest(paidBody({ totals: { grand_total: "0", total: "100" } })),
      mixed,
    );
    expect(lastLog(mixed).result).toBe("issued");
  });
});

describe("handleIssuance: ignored $0 orders leave an unmarked notice (#2350)", () => {
  const free = { grand_total: "0", total: "0" };
  const evtKeys = (deps: TestDeps) =>
    [...deps.ledgerKv.map.keys()].filter((k) => k.startsWith("evt:"));
  const record = (deps: TestDeps, key: string) =>
    JSON.parse(deps.ledgerKv.map.get(key) as string) as Record<string, unknown>;

  it("gate 9 (unlisted email): 200, a record with ids only, no marker, alertable", async () => {
    const deps = baseDeps({ hasGrandfathers: true, isGrandfathered: () => false });
    const res = await handleIssuance(
      makeRequest(paidBody({ eventId: "evt_g9", txnId: "txn_g9", totals: free })),
      deps,
    );
    expect(res.status).toBe(200);
    expect(noticeKeys(deps)).toEqual(["notice:live:free-unlisted:txn_g9"]);
    expect(record(deps, "notice:live:free-unlisted:txn_g9")).toEqual({
      stage: "free-unlisted",
      txnId: "txn_g9",
      eventId: "evt_g9",
      eventType: "transaction.completed",
      at: new Date(NOW).toISOString(),
    });
    expect(evtKeys(deps)).toEqual([]);
    expect(deps.ledgerKv.map.has("order:live:txn_g9")).toBe(false);
    expect(deps.sendEmail).not.toHaveBeenCalled();
    expect(isAlertable(lastLog(deps) as never)).toBe(true);
  });

  it("gate 7 (empty list): a free-list-empty record, no lookup, no marker", async () => {
    const deps = baseDeps({ hasGrandfathers: false });
    await handleIssuance(makeRequest(paidBody({ eventId: "evt_g7", totals: free })), deps);
    expect(deps.lookupCustomer).not.toHaveBeenCalled();
    expect(noticeKeys(deps)).toEqual(["notice:live:free-list-empty:txn_1"]);
    expect(record(deps, "notice:live:free-list-empty:txn_1").eventId).toBe("evt_g7");
    expect(evtKeys(deps)).toEqual([]);
  });

  it("a sandbox Worker stays silent at gate 7 (buyer unknown) and for an off-list buyer", async () => {
    const sandboxBuyers = new Set(["me@example.com"]);
    const g7 = baseDeps({ hasGrandfathers: false, sandboxBuyers });
    await handleIssuance(makeRequest(paidBody({ totals: free })), g7);
    expect(g7.lookupCustomer).not.toHaveBeenCalled();
    expect(lastLog(g7)).toEqual({ result: "ignored", ts: NOW / 1000 });
    expect(noticeKeys(g7)).toEqual([]);
    expect(isAlertable(lastLog(g7) as never)).toBe(false);

    const offList = baseDeps({
      hasGrandfathers: true,
      isGrandfathered: () => false,
      sandboxBuyers,
    });
    await handleIssuance(makeRequest(paidBody({ totals: free })), offList);
    expect(offList.lookupCustomer).toHaveBeenCalledOnce();
    expect(lastLog(offList)).toEqual({ result: "ignored", ts: NOW / 1000 });
    expect(noticeKeys(offList)).toEqual([]);

    // A listed sandbox buyer who is not grandfathered does reach gate 9.
    const listed = baseDeps({
      hasGrandfathers: true,
      isGrandfathered: () => false,
      sandboxBuyers: new Set(["buyer@example.com"]),
    });
    await handleIssuance(makeRequest(paidBody({ totals: free })), listed);
    expect(noticeKeys(listed)).toEqual(["notice:live:free-unlisted:txn_1"]);
  });

  it("a free order on an out-of-scope price stays silent (gate 5)", async () => {
    const deps = baseDeps({ hasGrandfathers: true });
    await handleIssuance(
      makeRequest(paidBody({ totals: free, items: [{ price: { id: "pri_other" } }] })),
      deps,
    );
    expect(lastLog(deps)).toEqual({ result: "ignored", ts: NOW / 1000 });
    expect(noticeKeys(deps)).toEqual([]);
  });

  it("recovery: listing the address and replaying the SAME event mints and clears the record", async () => {
    let listed = false;
    const deps = baseDeps({ hasGrandfathers: true, isGrandfathered: () => listed });
    const body = paidBody({ eventId: "evt_rec", totals: free });
    await handleIssuance(makeRequest(body), deps);
    expect(lastLog(deps).notice).toBe("free-unlisted");
    expect(deps.ledgerKv.map.has("evt:live:evt_rec")).toBe(false);

    listed = true;
    const res = await handleIssuance(makeRequest(body), deps);
    expect(res.status).toBe(200);
    expect(lastLog(deps)).toEqual({ result: "issued", ts: NOW / 1000 });
    expect(ledgerRec(deps).type).toBe("grandfathered");
    expect(deps.ledgerKv.map.get("evt:live:evt_rec")).toBe("done");
    // Resolved by the issuance itself, so the daily check stops reporting it.
    expect(noticeKeys(deps)).toEqual([]);
  });

  it("a free-list-empty record clears too once the list is put and the replay mints", async () => {
    const deps = baseDeps({ hasGrandfathers: false });
    const body = paidBody({ totals: free });
    await handleIssuance(makeRequest(body), deps);
    expect(noticeKeys(deps)).toEqual(["notice:live:free-list-empty:txn_1"]);
    deps.hasGrandfathers = true;
    deps.isGrandfathered = () => true;
    await handleIssuance(makeRequest(body), deps);
    expect(lastLog(deps).result).toBe("issued");
    expect(noticeKeys(deps)).toEqual([]);
  });

  it("a recovery replay whose email fails still clears the record; the retry re-drives the order", async () => {
    let listed = false;
    let emailUp = false;
    const deps = baseDeps({
      hasGrandfathers: true,
      isGrandfathered: () => listed,
      sendEmail: vi.fn(async () => ({ ok: emailUp })),
    });
    const body = paidBody({ totals: free });
    await handleIssuance(makeRequest(body), deps);
    listed = true;
    expect((await handleIssuance(makeRequest(body), deps)).status).toBe(500);
    expect(lastLog(deps).stage).toBe("email");
    // The order record now carries it: the delivery check's `unresolved` case.
    expect(noticeKeys(deps)).toEqual([]);
    expect(ledgerRec(deps).emailSent).toBe(false);
    emailUp = true;
    await handleIssuance(makeRequest(body), deps);
    expect(lastLog(deps).result).toBe("duplicate");
    expect(ledgerRec(deps).emailSent).toBe(true);
  });

  it("a test-mode Worker writes and clears under notice:test:", async () => {
    let listed = false;
    const deps = baseDeps({ isTest: true, hasGrandfathers: true, isGrandfathered: () => listed });
    const body = paidBody({ totals: free });
    await handleIssuance(makeRequest(body), deps);
    expect(noticeKeys(deps)).toEqual(["notice:test:free-unlisted:txn_1"]);
    listed = true;
    await handleIssuance(makeRequest(body), deps);
    expect(noticeKeys(deps)).toEqual([]);
  });

  it("a failed clear after issuance still issues; the record stays for the operator", async () => {
    let listed = false;
    const deps = baseDeps({ hasGrandfathers: true, isGrandfathered: () => listed });
    deps.ledgerKv.delete = async () => {
      throw new Error("KV down");
    };
    const body = paidBody({ totals: free });
    await handleIssuance(makeRequest(body), deps);
    listed = true;
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((l: string) => {
      lines.push(l);
    });
    try {
      expect((await handleIssuance(makeRequest(body), deps)).status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    expect(lastLog(deps).result).toBe("issued");
    expect(noticeKeys(deps)).toEqual(["notice:live:free-unlisted:txn_1"]);
    // The runbook tells the operator to look for exactly this line.
    expect(lines.map((l) => JSON.parse(l))).toContainEqual({
      result: "notice-clear-failed",
      ts: NOW / 1000,
      notice: "free-unlisted",
      ref: "txn_1",
    });
  });

  it("a mint that 500s after its order write is cleared by the re-drive", async () => {
    let listed = false;
    const deps = baseDeps({ hasGrandfathers: true, isGrandfathered: () => listed });
    const body = paidBody({ totals: free });
    await handleIssuance(makeRequest(body), deps);
    listed = true;
    const realPut = deps.entitlementKv.put.bind(deps.entitlementKv);
    let down = true;
    deps.entitlementKv.put = async (k, v, o) => {
      if (down) throw new Error("KV down");
      return realPut(k, v, o);
    };
    const realDelete = deps.ledgerKv.delete.bind(deps.ledgerKv);
    deps.ledgerKv.delete = async (k) => {
      if (down) throw new Error("KV down"); // the first attempt never reaches a working clear
      return realDelete(k);
    };
    expect((await handleIssuance(makeRequest(body), deps)).status).toBe(500);
    expect(noticeKeys(deps)).toEqual(["notice:live:free-unlisted:txn_1"]);
    down = false;
    await handleIssuance(makeRequest(body), deps);
    expect(lastLog(deps).result).toBe("duplicate");
    expect(noticeKeys(deps)).toEqual([]);
  });

  it("a paid issuance clears no notice record", async () => {
    const deps = baseDeps();
    deps.ledgerKv.map.set("notice:live:free-unlisted:txn_1", "{}");
    await handleIssuance(makeRequest(paidBody()), deps);
    expect(lastLog(deps).result).toBe("issued");
    expect(noticeKeys(deps)).toEqual(["notice:live:free-unlisted:txn_1"]);
  });

  it("a failed record write is a 500 notice-write; Paddle's retry then writes it", async () => {
    const deps = baseDeps({ hasGrandfathers: true, isGrandfathered: () => false });
    const realPut = deps.ledgerKv.put.bind(deps.ledgerKv);
    let down = true;
    deps.ledgerKv.put = async (k, v, o) => {
      if (down && k.startsWith("notice:")) throw new Error("KV down");
      return realPut(k, v, o);
    };
    const body = paidBody({ totals: free });
    expect((await handleIssuance(makeRequest(body), deps)).status).toBe(500);
    expect(lastLog(deps)).toEqual({ result: "error", ts: NOW / 1000, stage: "notice-write" });
    expect(noticeKeys(deps)).toEqual([]);

    down = false;
    expect((await handleIssuance(makeRequest(body), deps)).status).toBe(200);
    expect(noticeKeys(deps)).toEqual(["notice:live:free-unlisted:txn_1"]);
  });

  it("the refactor keeps marked notices marked and drops unmarked", async () => {
    const adj = baseDeps();
    await handleIssuance(makeRequest(refundBody({ eventId: "evt_rp", type: "partial" })), adj);
    expect(lastLog(adj).result).toBe("noticed");
    expect(adj.ledgerKv.map.get("evt:live:evt_rp")).toBe("done");

    const drop = baseDeps();
    await handleIssuance(makeRequest(paidBody({ eventId: "evt_dr", status: "billed" })), drop);
    expect(lastLog(drop).result).toBe("dropped");
    expect(drop.ledgerKv.map.has("evt:live:evt_dr")).toBe(false);
    expect(record(drop, "notice:live:dropped:evt_dr").eventId).toBe("evt_dr");
  });

  it("throttle: one shared key per ignored stage, still per ref for dropped", () => {
    const a = { result: "ignored" as const, ts: 0, notice: "free-unlisted" as const, ref: "txn_a" };
    const b = { ...a, ref: "txn_b" };
    expect(alertThrottleKey(a)).toBe("ignored:free-unlisted");
    expect(alertThrottleKey(b)).toBe(alertThrottleKey(a));
    expect(alertThrottleKey({ ...a, notice: "free-list-empty" })).toBe("ignored:free-list-empty");
    expect(
      alertThrottleKey({ result: "dropped", ts: 0, notice: "dropped", ref: "txn_a" }),
    ).not.toBe(alertThrottleKey({ result: "dropped", ts: 0, notice: "dropped", ref: "txn_b" }));
  });
});

describe("handleIssuance: buyer lookup mapping", () => {
  const fail = (status?: number) =>
    vi.fn(async () =>
      status === undefined ? { ok: false as const } : { ok: false as const, status },
    );

  it("404 and other 4xx → dropped; 401/403 → 500 paddle-api-auth; 429/5xx/network → 500 paddle-api", async () => {
    const cases: [number | undefined, number, Record<string, unknown>][] = [
      [404, 200, { result: "dropped" }],
      [400, 200, { result: "dropped" }],
      [422, 200, { result: "dropped" }],
      [401, 500, { result: "error", stage: "paddle-api-auth", status: 401 }],
      [403, 500, { result: "error", stage: "paddle-api-auth", status: 403 }],
      [408, 500, { result: "error", stage: "paddle-api", status: 408 }],
      [429, 500, { result: "error", stage: "paddle-api", status: 429 }],
      [503, 500, { result: "error", stage: "paddle-api", status: 503 }],
      [undefined, 500, { result: "error", stage: "paddle-api" }],
    ];
    for (const [status, http, expected] of cases) {
      const deps = baseDeps({ lookupCustomer: fail(status) });
      const res = await handleIssuance(makeRequest(paidBody()), deps);
      expect(res.status).toBe(http);
      expect(lastLog(deps)).toMatchObject(expected);
      expect(deps.ledgerKv.map.has("order:live:txn_1")).toBe(false);
    }
  });

  it("re-drives a ledger record that still carries a pre-2026-10-20 `name`, signing none", async () => {
    // Extra fields are tolerated, so an old-shape record is not "corrupt"; the
    // re-signed blob is built field by field and leaves the name out.
    const deps = baseDeps();
    deps.ledgerKv.map.set(
      "order:live:txn_1",
      JSON.stringify({
        orderId: "txn_1",
        licenseId: "lic-old",
        email: "buyer@example.com",
        name: "Jane Buyer",
        type: "personal",
        createdAt: new Date(NOW).toISOString(),
        updateWindowEnd: null,
        emailSent: false,
        refunded: false,
      }),
    );
    await handleIssuance(makeRequest(paidBody()), deps);
    expect(lastLog(deps).result).toBe("duplicate");
    const blob = deps.sendEmail.mock.calls[0][1] as string;
    expect(blobVerifies(blob)).toBe(true);
    expect(decodeBlob(blob).metadata).not.toHaveProperty("name");
    expect(decodeBlob(blob).metadata.id).toBe("lic-old");
    // Re-saving the record also drops the name from the ledger itself.
    const stored = JSON.parse(deps.ledgerKv.map.get("order:live:txn_1") as string);
    expect(stored.emailSent).toBe(true);
    expect(stored).not.toHaveProperty("name");
  });

  it("unusable email → dropped", async () => {
    const bad = baseDeps({ lookupCustomer: buyer("not-an-email@nodot") });
    await handleIssuance(makeRequest(paidBody()), bad);
    expect(lastLog(bad).result).toBe("dropped");
  });
});

describe("handleIssuance: gate and dispatcher", () => {
  it("missing Paddle-Signature → 400; bad signature → 401, no side effects", async () => {
    const deps = baseDeps();
    const req = new Request("https://x/", { method: "POST", body: paidBody() });
    expect((await handleIssuance(req, deps)).status).toBe(400);
    const bad = await handleIssuance(
      makeRequest(paidBody(), { sig: `ts=${NOW_S};h1=${"0".repeat(64)}` }),
      deps,
    );
    expect(bad.status).toBe(401);
    expect(deps.ledgerKv.map.size).toBe(0);
  });

  it("valid signature + non-JSON / missing event_type / missing event_id → dropped + notice record, not marked", async () => {
    for (const body of [
      "not json",
      JSON.stringify({ event_id: "evt_nt", data: {} }),
      JSON.stringify({ event_type: "transaction.completed", data: {} }),
    ]) {
      const deps = baseDeps();
      const res = await handleIssuance(makeRequest(body), deps);
      expect(res.status).toBe(200);
      expect(lastLog(deps).result).toBe("dropped");
      expect(noticeKeys(deps)).toHaveLength(1);
      expect(noticeKeys(deps)[0]).toMatch(/^notice:live:dropped:(evt_nt|body_[0-9a-f]{16})$/);
      expect([...deps.ledgerKv.map.keys()].some((k) => k.startsWith("evt:"))).toBe(false);
    }
  });

  it("an oversized body still 400s before verification", async () => {
    const deps = baseDeps();
    const big = JSON.stringify({ event_id: "evt_big", pad: "x".repeat(300_000) });
    expect((await handleIssuance(makeRequest(big), deps)).status).toBe(400);
    expect(deps.ledgerKv.map.size).toBe(0);
  });

  it("unknown event type → ignored and marked done", async () => {
    const deps = baseDeps();
    const body = JSON.stringify({ event_id: "evt_x", event_type: "checkout.created", data: {} });
    await handleIssuance(makeRequest(body), deps);
    expect(lastLog(deps)).toEqual({ result: "ignored", ts: NOW / 1000 });
    expect(deps.ledgerKv.map.get("evt:live:evt_x")).toBe("done");
  });

  it("a Notice outcome replies 200 (not 500), records, marks done; a Failure still replies 500", async () => {
    const deps = baseDeps();
    const body = JSON.stringify({
      event_id: "evt_ak",
      event_type: "api_key.expiring",
      data: { id: "apikey_01abc" },
    });
    const res = await handleIssuance(makeRequest(body), deps);
    expect(res.status).toBe(200);
    expect(lastLog(deps)).toEqual({
      result: "noticed",
      ts: NOW / 1000,
      notice: "api-key-expiry",
      ref: "apikey_01abc",
    });
    expect(
      JSON.parse(deps.ledgerKv.map.get("notice:live:api-key-expiry:apikey_01abc") as string),
    ).toEqual({
      stage: "api-key-expiry",
      eventId: "evt_ak",
      eventType: "api_key.expiring",
      at: new Date(NOW).toISOString(),
    });
    expect(deps.ledgerKv.map.get("evt:live:evt_ak")).toBe("done");

    const failing = baseDeps({ sendEmail: vi.fn(async () => ({ ok: false })) });
    expect((await handleIssuance(makeRequest(paidBody()), failing)).status).toBe(500);
  });

  it("an api_key event with an unexpected id shape falls back to event_id as ref", async () => {
    const deps = baseDeps();
    const body = JSON.stringify({
      event_id: "evt_ak2",
      event_type: "api_key.expired",
      data: { id: "WEIRD" },
    });
    await handleIssuance(makeRequest(body), deps);
    expect(noticeKeys(deps)).toEqual(["notice:live:api-key-expiry:evt_ak2"]);
  });

  it("a failed notice write → 500 and no marker", async () => {
    const deps = baseDeps();
    const realPut = deps.ledgerKv.put.bind(deps.ledgerKv);
    deps.ledgerKv.put = async (k, v, o) => {
      if (k.startsWith("notice:")) throw new Error("KV down");
      return realPut(k, v, o);
    };
    const body = refundBody({ eventId: "evt_np", type: "partial" });
    const res = await handleIssuance(makeRequest(body), deps);
    expect(res.status).toBe(500);
    expect(lastLog(deps)).toEqual({ result: "error", ts: NOW / 1000, stage: "notice-write" });
    expect(isAlertable({ result: "error", ts: 0, stage: "notice-write" })).toBe(true);
    expect(deps.ledgerKv.map.get("evt:live:evt_np")).toBeUndefined();
    // and a failed DROPPED record write too
    const dres = await handleIssuance(makeRequest("not json"), deps);
    expect(dres.status).toBe(500);
    expect(lastLog(deps)).toEqual({ result: "error", ts: NOW / 1000, stage: "notice-write" });
  });

  it("a malformed or over-long event_id is marked by its body digest, and a redelivery dedupes on it", async () => {
    for (const eventId of ["EVT-not-paddle", `evt_${"a".repeat(600)}`]) {
      const deps = baseDeps();
      const body = paidBody({ eventId });
      await handleIssuance(makeRequest(body), deps);
      expect(lastLog(deps).result).toBe("issued");
      const markers = [...deps.ledgerKv.map.keys()].filter((k) => k.startsWith("evt:"));
      expect(markers).toHaveLength(1);
      expect(markers[0]).toMatch(/^evt:live:body_[0-9a-f]{16}$/);
      await handleIssuance(makeRequest(body), deps);
      expect(lastLog(deps)).toEqual({ result: "duplicate", ts: NOW / 1000 });
      expect(deps.sendEmail).toHaveBeenCalledOnce();
    }
  });

  it("a dropped event writes notice:<mode>:dropped:<event_id> before replying, test mode keyed test", async () => {
    const deps = baseDeps({ isTest: true });
    await handleIssuance(makeRequest(paidBody({ eventId: "evt_dr", status: "paid" })), deps);
    expect(noticeKeys(deps)).toEqual(["notice:test:dropped:evt_dr"]);
    expect(lastLog(deps)).toEqual({
      result: "dropped",
      ts: NOW / 1000,
      notice: "dropped",
      ref: "evt_dr",
    });
    // The record carries the transaction when one could be derived.
    expect(JSON.parse(deps.ledgerKv.map.get("notice:test:dropped:evt_dr") as string)).toMatchObject(
      {
        stage: "dropped",
        txnId: "txn_1",
        eventType: "transaction.completed",
      },
    );
  });

  it("a dropped event's re-send after a fix reprocesses (not marked done)", async () => {
    const deps = baseDeps({
      lookupCustomer: vi.fn(async () => ({ ok: false as const, status: 404 })),
    });
    const body = paidBody({ eventId: "evt_re" });
    await handleIssuance(makeRequest(body), deps);
    expect(lastLog(deps).result).toBe("dropped");
    deps.lookupCustomer = buyer();
    await handleIssuance(makeRequest(body), deps);
    expect(lastLog(deps)).toEqual({ result: "issued", ts: NOW / 1000 });
  });
});

describe("the -partial alert text routes the operator through the ops §7 triage (#2682)", () => {
  // A pre-`lines` order's FULL dashboard refund also leaves `refund-partial`;
  // a straight hand revoke writes no tombstone when the order has no record,
  // so the alert must send the operator to the triage, by a name that exists.
  const ops = readFileSync(new URL("../../docs/licensing-operations.md", import.meta.url), "utf8");
  // Only §7 counts: the alert promises "ops §7", so the bullet moving to
  // another section must turn this red.
  const s7Start = ops.indexOf("\n## 7. ");
  const s7End = ops.indexOf("\n## 8. ", s7Start);
  const section7 = ops.slice(s7Start, s7End);
  for (const stage of ["refund-partial", "credit-partial"] as const) {
    it(stage, () => {
      expect(s7Start).toBeGreaterThan(-1);
      expect(s7End).toBeGreaterThan(s7Start);
      const text = NOTICE_TEXT[stage];
      const named = /ops §7 "([^"]+)"/.exec(text)?.[1];
      expect(named).toBe("What a refund through Paddle does to the key");
      expect(section7).toContain(`**${named}**`);
      expect(text).not.toMatch(/revoke by hand/i);
    });
  }
});

describe("handleIssuance: adjustments (first-match table)", () => {
  async function issued(o: { isTest?: boolean } = {}) {
    const deps = baseDeps(o);
    await handleIssuance(makeRequest(paidBody({ eventId: "evt_paid" })), deps);
    return deps;
  }

  const rows: [string, string, string, string, string | null][] = [
    // action, status, type, expected result, notice
    ["refund", "approved", "full", "revoked", null],
    ["refund", "approved", "partial", "noticed", "refund-partial"],
    ["credit", "approved", "full", "revoked", null],
    ["credit", "approved", "partial", "noticed", "credit-partial"],
    ["chargeback", "approved", "full", "revoked", null],
    ["chargeback", "approved", "partial", "revoked", null],
    ["chargeback_warning", "approved", "full", "settled", null],
    ["chargeback_warning_reverse", "approved", "partial", "settled", null],
    ["chargeback_reverse", "approved", "full", "noticed", "chargeback-reverse"],
    ["credit_reverse", "approved", "full", "noticed", "credit-reverse"],
    ["refund", "pending_approval", "full", "settled", null],
    ["refund", "rejected", "full", "settled", null],
    ["refund", "reversed", "full", "noticed", "adjustment-reversed"],
    ["chargeback", "reversed", "full", "noticed", "adjustment-reversed"],
    ["refund", "weird", "full", "dropped", "dropped"],
    ["weird", "approved", "full", "dropped", "dropped"],
    ["refund", "approved", "weird", "dropped", "dropped"],
  ];

  for (const [action, status, type, result, notice] of rows) {
    it(`${action}/${status}/${type} → ${result}${notice ? ` ${notice}` : ""}`, async () => {
      const deps = await issued();
      const licenseId = ledgerRec(deps).licenseId;
      const res = await handleIssuance(
        makeRequest(refundBody({ eventId: "evt_adj", action, status, type })),
        deps,
      );
      expect(res.status).toBe(200);
      expect(lastLog(deps).result).toBe(result);
      if (notice) expect(lastLog(deps).notice).toBe(notice);
      if (result === "revoked") {
        expectRevoked(deps, licenseId);
        expect(ledgerRec(deps).refunded).toBe(true);
      } else {
        expectLive(deps, licenseId);
        expect(ledgerRec(deps).refunded).toBe(false);
      }
      const marked = deps.ledgerKv.map.get("evt:live:evt_adj") === "done";
      expect(marked).toBe(result !== "dropped");
      if (result === "noticed") {
        const rec = JSON.parse(deps.ledgerKv.map.get(`notice:live:${notice}:adj_1`) as string);
        expect(rec).toMatchObject({
          stage: notice,
          txnId: "txn_1",
          eventType: "adjustment.created",
        });
      }
    });
  }

  describe("full or partial is read from the items too (#2658)", () => {
    // The live dashboard refund of 2026-12-03, relevant fields as delivered:
    // top-level `partial`, one `full` item carrying the whole total, keyed to
    // its transaction line by `item_id`.
    const liveItems = [
      {
        item_id: "txnitm_live",
        type: "full",
        amount: "4798",
        totals: { tax: "298", total: "4798", subtotal: "4500" },
      },
    ];
    const liveTotals = {
      total: "4798",
      subtotal: "4500",
      tax: "298",
      fee: "290",
      retained_fee: "290",
      earnings: "4210",
      currency_code: "USD",
    };
    // Each call gets its own `item_id` unless one is given, as Paddle's items
    // each name a distinct transaction line.
    let itemSeq = 0;
    const item = (type: string, itemId = `txnitm_${++itemSeq}`) => ({
      item_id: itemId,
      type,
      amount: "100",
    });
    const noIdItem = (type: string) => ({ type, amount: "100" });
    const line = { price: { id: "pri_test1" }, quantity: 1 };

    /** Mint an order, then shape its ledger record's `lines`: 1 or 2 as the
     * paid event set it, or rewritten to model a record written before the
     * field existed (`absent`) or a corrupt value (`string`). */
    type Shape = 1 | 2 | "absent" | "string";
    async function order(shape: Shape) {
      const deps = baseDeps();
      const items = shape === 2 ? [line, line] : [line];
      await handleIssuance(makeRequest(paidBody({ eventId: "evt_paid", items })), deps);
      const rec = ledgerRec(deps);
      expect(rec.lines).toBe(items.length); // the mint records the line count
      if (shape === "absent" || shape === "string") {
        const { lines: _lines, ...rest } = rec;
        const next = shape === "string" ? { ...rest, lines: String(items.length) } : rest;
        deps.ledgerKv.map.set("order:live:txn_1", JSON.stringify(next));
      }
      return deps;
    }

    const cases: [string, string, unknown, Shape, "revoked" | "noticed"][] = [
      // label, top-level type, items (undefined = key absent), order lines, expected
      ["the live dashboard payload, one-line order", "partial", liveItems, 1, "revoked"],
      [
        "both lines of a two-line order refunded whole",
        "partial",
        [item("full"), item("full")],
        2,
        "revoked",
      ],
      ["one line of a two-line order refunded whole", "partial", [item("full")], 2, "noticed"],
      [
        "one line listed twice (same item_id) on a two-line order",
        "partial",
        [item("full", "txnitm_dup"), item("full", "txnitm_dup")],
        2,
        "noticed",
      ],
      ["a full item without an item_id", "partial", [noIdItem("full")], 1, "noticed"],
      [
        "two full items, one without an item_id, two-line order",
        "partial",
        [item("full"), noIdItem("full")],
        2,
        "noticed",
      ],
      [
        "more full items than the order's lines",
        "partial",
        [item("full"), item("full")],
        1,
        "noticed",
      ],
      [
        "the live payload, record written before `lines`",
        "partial",
        liveItems,
        "absent",
        "noticed",
      ],
      ["the live payload, `lines` not a number", "partial", liveItems, "string", "noticed"],
      [
        "top-level full with a partial item (top-level wins)",
        "full",
        [item("partial")],
        1,
        "revoked",
      ],
      [
        "top-level full, record without `lines` (unchanged path)",
        "full",
        undefined,
        "absent",
        "revoked",
      ],
      ["one partial item", "partial", [item("partial")], 1, "noticed"],
      ["mixed full + partial items", "partial", [item("full"), item("partial")], 2, "noticed"],
      ["a full item beside a tax item", "partial", [item("full"), item("tax")], 2, "noticed"],
      ["one proration item", "partial", [item("proration")], 1, "noticed"],
      ["an undocumented item type", "partial", [item("weird")], 1, "noticed"],
      ["a null item beside a full one", "partial", [item("full"), null], 2, "noticed"],
      ["empty items", "partial", [], 1, "noticed"],
      ["missing items", "partial", undefined, 1, "noticed"],
      ["items not an array", "partial", { type: "full" }, 1, "noticed"],
    ];

    for (const action of ["refund", "credit"] as const) {
      for (const [label, type, items, shape, result] of cases) {
        it(`${action}: ${label} → ${result}`, async () => {
          const deps = await order(shape);
          const licenseId = ledgerRec(deps).licenseId;
          await handleIssuance(
            makeRequest(
              refundBody({
                eventId: "evt_adj",
                eventType: "adjustment.updated",
                action,
                type,
                items,
                totals: liveTotals,
              }),
            ),
            deps,
          );
          expect(lastLog(deps).result).toBe(result);
          if (result === "revoked") {
            expectRevoked(deps, licenseId);
            expect(ledgerRec(deps).refunded).toBe(true);
          } else {
            const stage = `${action}-partial`;
            expect(lastLog(deps).notice).toBe(stage);
            expect(deps.ledgerKv.map.has(`notice:live:${stage}:adj_1`)).toBe(true);
            expectLive(deps, licenseId);
            expect(ledgerRec(deps).refunded).toBe(false);
          }
        });
      }
    }

    /** An item-only full refund for an order with no ledger record. */
    async function unmatched(action: string) {
      const deps = baseDeps();
      const res = await handleIssuance(
        makeRequest(refundBody({ eventId: "evt_um", action, type: "partial", items: liveItems })),
        deps,
      );
      return { deps, res };
    }

    function expectUnmatchedNotice(deps: TestDeps, action: string, status: number) {
      const stage = `${action}-unmatched`;
      expect(status).toBe(200);
      expect(lastLog(deps).result).toBe("noticed");
      expect(lastLog(deps).notice).toBe(stage);
      expect(isAlertable(lastLog(deps) as never)).toBe(true);
      expect(deps.ledgerKv.map.has(`notice:live:${stage}:adj_1`)).toBe(true);
      expect(deps.ledgerKv.map.get("evt:live:evt_um")).toBe("done");
      // Fails closed: the refund tombstone the top-level path writes.
      expect(ledgerRec(deps)).toMatchObject({
        orderId: "txn_1",
        licenseId: "",
        email: "",
        refunded: true,
      });
      expect(deps.entitlementKv.map.size).toBe(0);
    }

    for (const action of ["refund", "credit"] as const) {
      it(`${action} with no order record: tombstone plus an alerted ${action}-unmatched notice at once`, async () => {
        const { deps, res } = await unmatched(action);
        expectUnmatchedNotice(deps, action, res.status);
      });

      it(`${action} before the purchase: the purchase then re-drives as duplicate, mints nothing and sends no email`, async () => {
        const { deps, res } = await unmatched(action);
        expectUnmatchedNotice(deps, action, res.status);
        await handleIssuance(makeRequest(paidBody({ eventId: "evt_late_paid" })), deps);
        expect(lastLog(deps)).toEqual({ result: "duplicate", ts: NOW / 1000 });
        expect(deps.entitlementKv.map.size).toBe(0);
        expect(deps.sendEmail).not.toHaveBeenCalled();
        expect([...deps.ledgerKv.map.keys()].some((k) => k.startsWith("txnlic:"))).toBe(false);
        expect(ledgerRec(deps).refunded).toBe(true);
      });
    }

    it("the -unmatched notice write fails → 500; the redelivery finds the tombstone and leaves the alerted refund-unmatched notice (#2673)", async () => {
      const deps = baseDeps();
      const realPut = deps.ledgerKv.put.bind(deps.ledgerKv);
      let down = true;
      deps.ledgerKv.put = async (k, v, o) => {
        if (down && k.startsWith("notice:")) throw new Error("KV down");
        return realPut(k, v, o);
      };
      const adj = refundBody({ eventId: "evt_nw", type: "partial", items: liveItems });
      expect((await handleIssuance(makeRequest(adj), deps)).status).toBe(500);
      expect(lastLog(deps)).toEqual({ result: "error", ts: NOW / 1000, stage: "notice-write" });
      expect(ledgerRec(deps)).toMatchObject({ licenseId: "", refunded: true }); // tombstone written

      down = false;
      expect((await handleIssuance(makeRequest(adj), deps)).status).toBe(200); // Paddle's redelivery
      expect(lastLog(deps).notice).toBe("refund-unmatched");
      expect(isAlertable(lastLog(deps) as never)).toBe(true);
      expect(deps.ledgerKv.map.has("notice:live:refund-unmatched:adj_1")).toBe(true);
      expect(deps.ledgerKv.map.get("evt:live:evt_nw")).toBe("done");
      expect(ledgerRec(deps)).toMatchObject({ licenseId: "", refunded: true }); // the tombstone stands
    });

    it("after an -unmatched tombstone, a later approved event for the same adjustment is unmatched again, under the same notice key", async () => {
      const { deps, res } = await unmatched("refund");
      expectUnmatchedNotice(deps, "refund", res.status);
      await handleIssuance(
        makeRequest(
          refundBody({
            eventId: "evt_um_again",
            eventType: "adjustment.updated",
            type: "partial",
            items: liveItems,
          }),
        ),
        deps,
      );
      // A tombstone carries no proof the §7 procedure ran, so it stays unmatched.
      expect(lastLog(deps).notice).toBe("refund-unmatched");
      expect(deps.ledgerKv.map.has("notice:live:refund-partial:adj_1")).toBe(false);
      expect(ledgerRec(deps).refunded).toBe(true); // the tombstone stands
    });

    for (const [label, items] of [
      ["a repeated item_id", [item("full", "txnitm_d"), item("full", "txnitm_d")]],
      ["a missing item_id", [noIdItem("full")]],
    ] as const) {
      it(`refund before the purchase with ${label}: a notice, as before (the items alone rule out full)`, async () => {
        const deps = baseDeps();
        const res = await handleIssuance(
          makeRequest(refundBody({ type: "partial", items: [...items] })),
          deps,
        );
        expect(res.status).toBe(200);
        expect(lastLog(deps).result).toBe("noticed");
        expect(lastLog(deps).notice).toBe("refund-partial");
        expect(deps.ledgerKv.map.has("order:live:txn_1")).toBe(false);
      });
    }

    it("pending on adjustment.created, then approved on adjustment.updated: settles, then revokes", async () => {
      const deps = await order(1);
      const licenseId = ledgerRec(deps).licenseId;
      const body = { type: "partial", items: liveItems, totals: liveTotals };
      await handleIssuance(makeRequest(refundBody({ ...body, status: "pending_approval" })), deps);
      expect(lastLog(deps).result).toBe("settled");
      expectLive(deps, licenseId);
      await handleIssuance(
        makeRequest(refundBody({ ...body, eventType: "adjustment.updated" })),
        deps,
      );
      expect(lastLog(deps).result).toBe("revoked");
      expectRevoked(deps, licenseId);
      expect(ledgerRec(deps).refunded).toBe(true);
    });

    it("a credit approved on adjustment.created with items only revokes", async () => {
      const deps = await order(1);
      const licenseId = ledgerRec(deps).licenseId;
      await handleIssuance(
        makeRequest(
          refundBody({
            eventType: "adjustment.created",
            action: "credit",
            type: "partial",
            items: liveItems,
          }),
        ),
        deps,
      );
      expect(lastLog(deps).result).toBe("revoked");
      expectRevoked(deps, licenseId);
    });

    it("an item-path revoke tombstones every license in the txnlic: index, and keeps `lines`", async () => {
      const deps = await order(1);
      const licenseId = ledgerRec(deps).licenseId;
      deps.ledgerKv.map.set("txnlic:live:txn_1:lic-extra", "");
      deps.entitlementKv.map.set("lic-extra", "live-placeholder");
      await handleIssuance(makeRequest(refundBody({ type: "partial", items: liveItems })), deps);
      expect(lastLog(deps).result).toBe("revoked");
      expectRevoked(deps, licenseId);
      expectRevoked(deps, "lic-extra");
      expect(ledgerRec(deps).lines).toBe(1); // the refund rewrite keeps the field
    });

    it("a re-drive of the paid event keeps `lines` on the record", async () => {
      const deps = baseDeps({ sendEmail: vi.fn(async () => ({ ok: false })) });
      const paid = paidBody({ eventId: "evt_rd", items: [line, line] });
      await handleIssuance(makeRequest(paid), deps);
      deps.sendEmail = vi.fn(async () => ({ ok: true }));
      await handleIssuance(makeRequest(paid), deps); // re-drive: sends, rewrites the record
      expect(ledgerRec(deps).emailSent).toBe(true);
      expect(ledgerRec(deps).lines).toBe(2);
    });

    it("an undocumented top-level type is still dropped, even with every item full", async () => {
      const deps = await issued();
      const licenseId = ledgerRec(deps).licenseId;
      await handleIssuance(makeRequest(refundBody({ type: "weird", items: liveItems })), deps);
      expect(lastLog(deps).result).toBe("dropped");
      expectLive(deps, licenseId);
    });

    it("a chargeback is unchanged by its items: a partial one with partial items still revokes", async () => {
      const deps = await issued();
      const licenseId = ledgerRec(deps).licenseId;
      await handleIssuance(
        makeRequest(
          refundBody({ action: "chargeback", type: "partial", items: [item("partial")] }),
        ),
        deps,
      );
      expect(lastLog(deps).result).toBe("revoked");
      expectRevoked(deps, licenseId);
    });
  });

  it("pending → approved: settles, then revokes on adjustment.updated", async () => {
    const deps = await issued();
    const licenseId = ledgerRec(deps).licenseId;
    await handleIssuance(makeRequest(refundBody({ status: "pending_approval" })), deps);
    expect(lastLog(deps).result).toBe("settled");
    expectLive(deps, licenseId);
    await handleIssuance(makeRequest(refundBody({ eventType: "adjustment.updated" })), deps);
    expect(lastLog(deps).result).toBe("revoked");
    expectRevoked(deps, licenseId);
  });

  it("pending → rejected: settles twice, license kept", async () => {
    const deps = await issued();
    const licenseId = ledgerRec(deps).licenseId;
    await handleIssuance(makeRequest(refundBody({ status: "pending_approval" })), deps);
    await handleIssuance(
      makeRequest(refundBody({ eventType: "adjustment.updated", status: "rejected" })),
      deps,
    );
    expect(lastLog(deps).result).toBe("settled");
    expectLive(deps, licenseId);
  });

  it("a partial refund before the paid event → notice only; the later paid event still issues", async () => {
    const deps = baseDeps();
    await handleIssuance(makeRequest(refundBody({ type: "partial" })), deps);
    expect(lastLog(deps).result).toBe("noticed");
    expect(deps.ledgerKv.map.has("order:live:txn_1")).toBe(false);
    await handleIssuance(makeRequest(paidBody()), deps);
    expect(lastLog(deps)).toEqual({ result: "issued", ts: NOW / 1000 });
  });

  it("a full refund before the paid event tombstones, raises refund-unmatched and blocks issuance", async () => {
    const deps = baseDeps();
    await handleIssuance(makeRequest(refundBody({ txnId: "txn_race" })), deps);
    expect(lastLog(deps)).toMatchObject({ result: "noticed", notice: "refund-unmatched" });
    expect(isAlertable(lastLog(deps) as never)).toBe(true);
    await handleIssuance(makeRequest(paidBody({ txnId: "txn_race" })), deps);
    expect(lastLog(deps)).toEqual({ result: "duplicate", ts: NOW / 1000 });
    expect(deps.entitlementKv.map.size).toBe(0);
    expect(deps.sendEmail).not.toHaveBeenCalled();
  });

  it("does not resurrect a refunded entitlement when the paid event retries", async () => {
    const deps = baseDeps({ sendEmail: vi.fn(async () => ({ ok: false })) });
    const paid = paidBody({ eventId: "evt_p1" });
    await handleIssuance(makeRequest(paid), deps);
    const licenseId = ledgerRec(deps).licenseId;
    await handleIssuance(makeRequest(refundBody()), deps);
    expectRevoked(deps, licenseId);
    await handleIssuance(makeRequest(paid), deps);
    expectRevoked(deps, licenseId);
  });

  it("an adjustment with a malformed transaction_id is dropped, even when pending (placement guess)", async () => {
    const deps = await issued();
    await handleIssuance(
      makeRequest(refundBody({ txnId: "bogus", status: "pending_approval" })),
      deps,
    );
    expect(lastLog(deps).result).toBe("dropped");
  });

  it("two notices / two drops for different refs both alert (throttle keyed by ref)", () => {
    const a = {
      result: "noticed" as const,
      ts: 0,
      notice: "refund-partial" as const,
      ref: "adj_a",
    };
    const b = { ...a, ref: "adj_b" };
    expect(alertThrottleKey(a)).not.toBe(alertThrottleKey(b));
    expect(
      alertThrottleKey({ result: "dropped", ts: 0, notice: "dropped", ref: "evt_a" }),
    ).not.toBe(alertThrottleKey({ result: "dropped", ts: 0, notice: "dropped", ref: "evt_b" }));
    expect(alertThrottleKey({ result: "error", ts: 0, stage: "email" })).toBe("error:email");
  });
});

describe("handleIssuance: double mint", () => {
  it("two mints for one txn → two txnlic keys; a full refund tombstones both", async () => {
    const deps = baseDeps();
    // Simulate the race: both requests read "no record" through the recheck.
    const realGet = deps.ledgerKv.get.bind(deps.ledgerKv);
    let blind = true;
    deps.ledgerKv.get = vi.fn(async (k: string) =>
      blind && k.startsWith("order:") ? null : realGet(k),
    );
    await handleIssuance(makeRequest(paidBody({ eventId: "evt_m1" })), deps);
    await handleIssuance(makeRequest(paidBody({ eventId: "evt_m2" })), deps);
    blind = false;
    const idx = [...deps.ledgerKv.map.keys()].filter((k) => k.startsWith("txnlic:live:txn_1:"));
    expect(idx).toHaveLength(2);
    const ids = idx.map((k) => k.split(":").at(-1) as string);
    expect(ledgerRec(deps).licenseId).toBe(ids[1]); // ledger holds only the second
    await handleIssuance(makeRequest(refundBody()), deps);
    for (const id of ids) expectRevoked(deps, id);
  });

  it("applyRefund pages through a multi-page list", async () => {
    const deps = baseDeps();
    await handleIssuance(makeRequest(paidBody()), deps);
    deps.ledgerKv.map.set("txnlic:live:txn_1:lic-extra", "");
    const realList = deps.ledgerKv.list;
    deps.ledgerKv.list = vi.fn(async (o: { prefix: string; cursor?: string }) => {
      const all = (await realList(o)).keys;
      return o.cursor === undefined
        ? { keys: all.slice(0, 1), list_complete: false, cursor: "c1" }
        : { keys: all.slice(1), list_complete: true };
    });
    await handleIssuance(makeRequest(refundBody()), deps);
    expectRevoked(deps, "lic-1");
    expectRevoked(deps, "lic-extra");
  });

  it("the index entry is written BEFORE the ledger record (index ⊇ ledger)", async () => {
    const deps = baseDeps();
    const realPut = deps.ledgerKv.put.bind(deps.ledgerKv);
    deps.ledgerKv.put = async (k, v, o) => {
      if (k.startsWith("txnlic:")) throw new Error("KV down");
      return realPut(k, v, o);
    };
    const res = await handleIssuance(makeRequest(paidBody()), deps);
    expect(res.status).toBe(500);
    expect(deps.ledgerKv.map.has("order:live:txn_1")).toBe(false);
  });

  it("a refund still revokes the ledger's own license when the index listing is stale", async () => {
    // KV list() lags writes by up to ~60 s; the ledger's licenseId is the
    // backstop for a refund that lands inside that window.
    const deps = baseDeps();
    await handleIssuance(makeRequest(paidBody()), deps);
    deps.ledgerKv.list = vi.fn(async () => ({ keys: [], list_complete: true }));
    await handleIssuance(makeRequest(refundBody()), deps);
    expectRevoked(deps, "lic-1");
  });

  it("a refund writes the ledger flag BEFORE the entitlements", async () => {
    // So a redelivery racing the refund sees `refunded` and cannot re-drive the
    // live entitlement back over the tombstone.
    const deps = baseDeps();
    await handleIssuance(makeRequest(paidBody()), deps);
    deps.entitlementKv.put = vi.fn(async () => {
      throw new Error("KV down");
    });
    const res = await handleIssuance(makeRequest(refundBody()), deps);
    expect(res.status).toBe(500);
    expect(ledgerRec(deps).refunded).toBe(true);
  });

  it("in test mode the index is mode-scoped and no entitlement is written", async () => {
    const deps = baseDeps({ isTest: true });
    await handleIssuance(makeRequest(paidBody()), deps);
    expect(deps.ledgerKv.map.has("txnlic:test:txn_1:lic-1")).toBe(true);
    await handleIssuance(makeRequest(refundBody()), deps);
    expect(deps.entitlementKv.map.size).toBe(0);
    expect(ledgerRec(deps, "txn_1", "test").refunded).toBe(true);
  });
});

describe("handleIssuance: pre-commit recheck", () => {
  it("issue() defers to a refund tombstone that lands between its read and commit", async () => {
    const deps = baseDeps();
    const tombstone = JSON.stringify({
      orderId: "txn_ri",
      licenseId: "",
      email: "",
      type: "personal",
      createdAt: new Date(NOW).toISOString(),
      updateWindowEnd: null,
      emailSent: true,
      refunded: true,
    });
    let calls = 0;
    const realGet = deps.ledgerKv.get.bind(deps.ledgerKv);
    deps.ledgerKv.get = vi.fn(async (k: string) => {
      if (k === "order:live:txn_ri") return ++calls > 1 ? tombstone : null;
      return realGet(k);
    });
    await handleIssuance(makeRequest(paidBody({ txnId: "txn_ri" })), deps);
    expect(lastLog(deps)).toEqual({ result: "duplicate", ts: NOW / 1000 });
    expect(deps.entitlementKv.map.size).toBe(0);
    expect([...deps.ledgerKv.map.keys()].some((k) => k.startsWith("txnlic:"))).toBe(false);
  });
});

describe("issuance → update Worker contract", () => {
  const MANIFEST = '{"version":"9.9.9","platforms":{}}';
  function checkUpdate(deps: TestDeps, licenseId: string) {
    const headers = new Headers();
    headers.set(LICENSE_HEADER, licenseId);
    return handleUpdateRequest(new Request("https://updates.example/latest.json", { headers }), {
      kv: deps.entitlementKv,
      latestJsonUrl: "https://example.com/latest.json",
      fetchFn: (async () => new Response(MANIFEST, { status: 200 })) as unknown as typeof fetch,
      now: () => NOW,
    });
  }
  it("an issued license is served an update; after a full refund it gets 204", async () => {
    const deps = baseDeps();
    await handleIssuance(makeRequest(paidBody()), deps);
    const { licenseId } = ledgerRec(deps);
    expect((await checkUpdate(deps, licenseId)).status).toBe(200);
    await handleIssuance(makeRequest(refundBody()), deps);
    expect((await checkUpdate(deps, licenseId)).status).toBe(204);
  });
});

describe("handleIssuance: fail-closed gates", () => {
  it("503 when the webhook secret is unconfigured; 405 on non-POST", async () => {
    expect(
      (await handleIssuance(makeRequest(paidBody()), baseDeps({ webhookSecret: "" }))).status,
    ).toBe(503);
    expect(
      (await handleIssuance(makeRequest(paidBody(), { method: "GET" }), baseDeps())).status,
    ).toBe(405);
  });

  it("the done-marker short-circuit is unreachable without a valid signature", async () => {
    const deps = baseDeps();
    deps.ledgerKv.map.set("evt:live:evt_1", "done");
    const res = await handleIssuance(
      makeRequest(paidBody({ eventId: "evt_1" }), { sig: `ts=${NOW_S};h1=${"0".repeat(64)}` }),
      deps,
    );
    expect(res.status).toBe(401);
  });
});

// ===========================================================================
describe("default fetch wiring (env → deps)", () => {
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  const nowTs = () => Math.floor(Date.now() / 1000).toString();
  const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();

  function makeEnv(overrides: Record<string, unknown> = {}) {
    return {
      PADDLE_WEBHOOK_SECRET: SECRET,
      PADDLE_API_KEY: "pdl_live_apikey_test1",
      PADDLE_PRICE_IDS: "pri_test1",
      PADDLE_NOTIFICATION_SETTING_ID: "ntfset_1",
      TANDEM_PRIVATE_KEY: pem,
      RESEND_API_KEY: "re_test",
      RESEND_FROM: "Tandem <noreply@example.com>",
      SUPPORT_EMAIL: "support@tandem.test",
      LICENSE_KV: makeKv(),
      LEDGER_KV: makeKv(),
      ...overrides,
    };
  }

  /** Routes by host: Paddle → a customer, Resend → an email id, else 200 {}. */
  function routedFetch(o: { resend?: number; paddle?: number } = {}) {
    return vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (
        url.startsWith("https://api.paddle.com/") ||
        url.startsWith("https://sandbox-api.paddle.com/")
      ) {
        return o.paddle && o.paddle !== 200
          ? new Response("{}", { status: o.paddle })
          : new Response(JSON.stringify({ data: { email: "buyer@example.com", name: "Jane" } }), {
              status: 200,
            });
      }
      if (url === "https://api.resend.com/emails") {
        return new Response('{"id":"em_1"}', { status: o.resend ?? 200 });
      }
      return new Response("{}", { status: 200 });
    });
  }
  const callsTo = (m: ReturnType<typeof routedFetch>, prefix: string) =>
    m.mock.calls.filter(([u]) => String(u).startsWith(prefix));

  async function captureLogs(fn: () => Promise<unknown>) {
    const logs: Record<string, unknown>[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => {
      logs.push(JSON.parse(line));
    });
    try {
      await fn();
    } finally {
      spy.mockRestore();
    }
    return logs.filter((e) => e.result === "error").map((e) => e.stage);
  }

  beforeEach(() => {
    _resetAlertThrottleForTests();
    _setTrustedKeyIdsForTests([TEST_KEY_ID]);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    _setTrustedKeyIdsForTests();
  });

  it("a signing key no build trusts → 503 at stage config", async () => {
    _setTrustedKeyIdsForTests(TRUSTED_KEY_IDS);
    const env = makeEnv();
    const stages = await captureLogs(async () => {
      const res = await issuanceWorker.fetch(
        makeRequest(paidBody(), { ts: nowTs() }),
        env as never,
      );
      expect(res.status).toBe(503);
    });
    expect(stages).toContain("config");
    expect(env.LEDGER_KV.map.size).toBe(0);
  });

  it("an unset signing key on a cold isolate → 503 at stage config, not a silent 500", async () => {
    // beforeEach leaves the signer cache empty, which is a cold isolate: the
    // first request after a deploy that forgot `secret put TANDEM_PRIVATE_KEY`.
    const env = makeEnv({ TANDEM_PRIVATE_KEY: undefined });
    const stages = await captureLogs(async () => {
      const res = await issuanceWorker.fetch(
        makeRequest(paidBody(), { ts: nowTs() }),
        env as never,
      );
      expect(res.status).toBe(503);
    });
    expect(stages).toEqual(["config"]);
    expect(env.LEDGER_KV.map.size).toBe(0);
  });

  it("production: looks up the buyer at api.paddle.com, mints, emails via Resend", async () => {
    const fetchMock = routedFetch();
    vi.stubGlobal("fetch", fetchMock);
    const env = makeEnv();
    const res = await issuanceWorker.fetch(
      makeRequest(paidBody({ txnId: "txn_w" }), { ts: nowTs() }),
      env as never,
    );
    expect(res.status).toBe(200);
    expect(env.LEDGER_KV.map.has("order:live:txn_w")).toBe(true);
    expect(env.LICENSE_KV.map.size).toBe(1);
    const [lookup] = callsTo(fetchMock, "https://api.paddle.com/");
    expect(String(lookup[0])).toBe("https://api.paddle.com/customers/ctm_1");
    expect((lookup[1]?.headers as Record<string, string>).Authorization).toBe(
      "Bearer pdl_live_apikey_test1",
    );
    const [[, init]] = callsTo(fetchMock, "https://api.resend.com/emails");
    const sent = JSON.parse(init?.body as string);
    expect(sent.to).toBe("buyer@example.com");
    expect(sent.reply_to).toBe("support@tandem.test");
    const fileBytes = Buffer.from(sent.attachments[0].content, "base64").toString("utf-8");
    expect(blobVerifies(fileBytes)).toBe(true);
    // Paddle answered with a name ("Jane"); none of it reaches the key, the
    // ledger or the greeting.
    expect(decodeBlob(fileBytes).metadata).not.toHaveProperty("name");
    expect(JSON.parse(env.LEDGER_KV.map.get("order:live:txn_w") as string)).not.toHaveProperty(
      "name",
    );
    expect(sent.text).not.toContain("Jane");
    for (const line of (sent.text as string).split("\n"))
      expect(line.length).toBeLessThanOrEqual(72);
  });

  it("sends the trimmed SUPPORT_EMAIL: Unicode padding never reaches the body or reply_to", async () => {
    const fetchMock = routedFetch();
    vi.stubGlobal("fetch", fetchMock);
    const env = makeEnv({
      SUPPORT_EMAIL: `${String.fromCodePoint(0xfeff)} support@tandem.test${String.fromCodePoint(0xa0)}`,
    });
    const res = await issuanceWorker.fetch(
      makeRequest(paidBody({ txnId: "txn_pad" }), { ts: nowTs() }),
      env as never,
    );
    expect(res.status).toBe(200);
    const [[, init]] = callsTo(fetchMock, "https://api.resend.com/emails");
    const sent = JSON.parse(init?.body as string);
    expect(sent.reply_to).toBe("support@tandem.test");
    expect(
      [...(sent.text as string)].filter((ch) => (ch.codePointAt(0) as number) >= 0x80),
    ).toEqual([]);
  });

  it("a sandbox key derives the sandbox host", async () => {
    const fetchMock = routedFetch();
    vi.stubGlobal("fetch", fetchMock);
    const env = makeEnv({
      PADDLE_API_KEY: "pdl_sdbx_apikey_test1",
      TANDEM_ISSUANCE_ENV: "sandbox",
      SANDBOX_SIGNING_UNTIL: inDays(3),
      SANDBOX_BUYER_EMAILS: "buyer@example.com",
    });
    const res = await issuanceWorker.fetch(
      makeRequest(paidBody({ txnId: "txn_s" }), { ts: nowTs() }),
      env as never,
    );
    expect(res.status).toBe(200);
    expect(callsTo(fetchMock, "https://sandbox-api.paddle.com/customers/")).toHaveLength(1);
    expect(env.LEDGER_KV.map.has("order:test:txn_s")).toBe(true);
    expect(env.LICENSE_KV.map.size).toBe(0);
  });

  it("does not alert on an ordinary successful issuance — and issuance happened", async () => {
    const fetchMock = routedFetch();
    vi.stubGlobal("fetch", fetchMock);
    const env = makeEnv({ ALERT_WEBHOOK_URL: "https://hooks.example.com/quiet" });
    await issuanceWorker.fetch(
      makeRequest(paidBody({ txnId: "txn_q" }), { ts: nowTs() }),
      env as never,
    );
    expect(env.LEDGER_KV.map.has("order:live:txn_q")).toBe(true);
    expect(callsTo(fetchMock, "https://hooks.example.com/quiet")).toHaveLength(0);
  });

  it("routes an EMAIL failure away from Resend", async () => {
    const fetchMock = routedFetch({ resend: 422 });
    vi.stubGlobal("fetch", fetchMock);
    const env = makeEnv({
      ALERT_WEBHOOK_URL: "https://hooks.example.com/xyz",
      ALERT_EMAIL: "ops@example.com",
    });
    const res = await issuanceWorker.fetch(makeRequest(paidBody(), { ts: nowTs() }), env as never);
    expect(res.status).toBe(500);
    expect(callsTo(fetchMock, "https://hooks.example.com/xyz")).toHaveLength(1);
    expect(callsTo(fetchMock, "https://api.resend.com/emails")).toHaveLength(1);
  });

  it("a dropped event alerts with the 200-reply tail and carries no ids", async () => {
    const fetchMock = routedFetch();
    vi.stubGlobal("fetch", fetchMock);
    const env = makeEnv({ ALERT_WEBHOOK_URL: "https://hooks.example.com/d" });
    await issuanceWorker.fetch(
      makeRequest(paidBody({ eventId: "evt_dropx", txnId: "txn_dropx", status: "paid" }), {
        ts: nowTs(),
      }),
      env as never,
    );
    const [alert] = callsTo(fetchMock, "https://hooks.example.com/d");
    const text = JSON.parse(alert[1]?.body as string).text as string;
    expect(text).toMatch(/could not be fulfilled/);
    expect(text).toMatch(/Paddle will not retry this/);
    expect(text).not.toContain("evt_dropx");
    expect(text).not.toContain("txn_dropx");
  });

  it("two drops for different events within 5 minutes both alert", async () => {
    const fetchMock = routedFetch();
    vi.stubGlobal("fetch", fetchMock);
    const env = makeEnv({ ALERT_WEBHOOK_URL: "https://hooks.example.com/t" });
    for (const id of ["evt_da", "evt_db"]) {
      await issuanceWorker.fetch(
        makeRequest(paidBody({ eventId: id, status: "paid" }), { ts: nowTs() }),
        env as never,
      );
    }
    expect(callsTo(fetchMock, "https://hooks.example.com/t")).toHaveLength(2);
  });

  it("a paddle-api-auth failure alerts with its own arm", async () => {
    const fetchMock = routedFetch({ paddle: 401 });
    vi.stubGlobal("fetch", fetchMock);
    const env = makeEnv({ ALERT_WEBHOOK_URL: "https://hooks.example.com/a" });
    const res = await issuanceWorker.fetch(makeRequest(paidBody(), { ts: nowTs() }), env as never);
    expect(res.status).toBe(500);
    const [alert] = callsTo(fetchMock, "https://hooks.example.com/a");
    const text = JSON.parse(alert[1]?.body as string).text as string;
    expect(text).toContain("lacks customer.read");
    expect(text).toContain("60 attempts");
  });

  it("alert bodies carry no PII", async () => {
    const fetchMock = routedFetch({ resend: 422 });
    vi.stubGlobal("fetch", fetchMock);
    const env = makeEnv({ ALERT_WEBHOOK_URL: "https://hooks.example.com/pii" });
    await issuanceWorker.fetch(
      makeRequest(paidBody({ txnId: "txn_pii" }), { ts: nowTs() }),
      env as never,
    );
    const [alert] = callsTo(fetchMock, "https://hooks.example.com/pii");
    const text = JSON.parse(alert[1]?.body as string).text as string;
    expect(text).not.toContain("buyer@example.com");
    expect(text).not.toContain("txn_pii");
  });

  it("grandfather matching is case-insensitive and a 100% order from a listed buyer issues", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) =>
        String(input).startsWith("https://api.paddle.com/")
          ? new Response(JSON.stringify({ data: { email: "alice@EXAMPLE.com", name: "A" } }))
          : new Response("{}"),
      ),
    );
    const env = makeEnv({ GRANDFATHER_EMAILS: "Alice@Example.com, bob@x.co" });
    await issuanceWorker.fetch(
      makeRequest(paidBody({ txnId: "txn_g", totals: { grand_total: "0", total: "0" } }), {
        ts: nowTs(),
      }),
      env as never,
    );
    expect(JSON.parse(env.LEDGER_KV.map.get("order:live:txn_g") as string).type).toBe(
      "grandfathered",
    );
  });

  it("config guard order: key → support → resend → api-key → price-ids → env-mismatch → sandbox-until", async () => {
    vi.stubGlobal("fetch", routedFetch());
    const stages = await captureLogs(async () => {
      const envs = [
        { RESEND_FROM: "REPLACE_WITH_VERIFIED_SENDER", PADDLE_API_KEY: undefined },
        { SUPPORT_EMAIL: "  ", RESEND_FROM: undefined },
        { TANDEM_PRIVATE_KEY: "garbage-not-a-pem", SUPPORT_EMAIL: "  " },
        { PADDLE_API_KEY: undefined, PADDLE_PRICE_IDS: "" },
        { PADDLE_API_KEY: "legacy_key_format" },
        { PADDLE_PRICE_IDS: "", TANDEM_ISSUANCE_ENV: "sandbox" },
        { PADDLE_PRICE_IDS: "pri_ok, PRI_bad" },
        { TANDEM_ISSUANCE_ENV: "sandbox" },
        { PADDLE_API_KEY: "pdl_sdbx_apikey_x" },
        { PADDLE_API_KEY: "pdl_sdbx_apikey_x", SANDBOX_SIGNING_UNTIL: inDays(3) },
      ];
      for (const o of envs) {
        await issuanceWorker.fetch(makeRequest(paidBody(), { ts: nowTs() }), makeEnv(o) as never);
      }
    });
    expect(stages).toEqual([
      "config-resend-from",
      "config-support-email",
      "config",
      "config-paddle-api-key",
      "config-paddle-api-key",
      "config-price-ids",
      "config-price-ids",
      "config-env-mismatch",
      "config-sandbox-until",
      "config-sandbox-buyers",
    ]);
  });

  it("SANDBOX_SIGNING_UNTIL: missing, past, > 7 days → 503; valid date → allowed; nothing minted when refused", async () => {
    vi.stubGlobal("fetch", routedFetch());
    for (const until of [undefined, inDays(-1), inDays(8), "garbage"]) {
      const env = makeEnv({ PADDLE_API_KEY: "pdl_sdbx_apikey_x", SANDBOX_SIGNING_UNTIL: until });
      const res = await issuanceWorker.fetch(
        makeRequest(paidBody(), { ts: nowTs() }),
        env as never,
      );
      expect(res.status).toBe(503);
      expect(env.LEDGER_KV.map.size).toBe(0);
    }
    // the ops §8 end-to-end configuration: sandbox key + production
    const ok = makeEnv({
      PADDLE_API_KEY: "pdl_sdbx_apikey_x",
      SANDBOX_SIGNING_UNTIL: inDays(3),
      SANDBOX_BUYER_EMAILS: "Buyer@Example.com",
    });
    expect(
      (await issuanceWorker.fetch(makeRequest(paidBody(), { ts: nowTs() }), ok as never)).status,
    ).toBe(200);
    expect(ok.LEDGER_KV.map.has("order:live:txn_1")).toBe(true); // listed buyer → minted
  });

  it("a sandbox key with an empty, placeholder or malformed SANDBOX_BUYER_EMAILS → 503 config-sandbox-buyers, nothing minted", async () => {
    vi.stubGlobal("fetch", routedFetch());
    // The middle value is the literal wrangler.toml ships.
    for (const buyers of [" , ", "REPLACE_WITH_YOUR_OWN_TEST_EMAIL", "me@x.co, oops"]) {
      const env = makeEnv({
        PADDLE_API_KEY: "pdl_sdbx_apikey_x",
        SANDBOX_SIGNING_UNTIL: inDays(3),
        SANDBOX_BUYER_EMAILS: buyers,
      });
      const stages = await captureLogs(async () => {
        const res = await issuanceWorker.fetch(
          makeRequest(paidBody(), { ts: nowTs() }),
          env as never,
        );
        expect(res.status).toBe(503);
      });
      expect(stages, buyers).toEqual(["config-sandbox-buyers"]);
      expect(env.LEDGER_KV.map.size).toBe(0);
    }
  });

  it("a free order with GRANDFATHER_EMAILS unset makes no Paddle API call (wiring)", async () => {
    const f = routedFetch();
    vi.stubGlobal("fetch", f);
    const env = makeEnv();
    const body = paidBody({ totals: { grand_total: "0", total: "0" } });
    await captureLogs(() => issuanceWorker.fetch(makeRequest(body, { ts: nowTs() }), env as never));
    expect(callsTo(f, "https://api.paddle.com/")).toHaveLength(0);
    expect(env.LEDGER_KV.map.has("order:live:txn_1")).toBe(false);
    expect(env.LEDGER_KV.map.has("notice:live:free-list-empty:txn_1")).toBe(true);
  });

  it("an ignored $0 order alerts through the webhook: once per stage per slot, no ids (#2350)", async () => {
    const hook = "https://hooks.example.com/free";
    const f = routedFetch();
    vi.stubGlobal("fetch", f);
    const env = makeEnv({ ALERT_WEBHOOK_URL: hook, GRANDFATHER_EMAILS: "someone@example.com" });
    const send = (txnId: string) =>
      captureLogs(() =>
        issuanceWorker.fetch(
          makeRequest(paidBody({ txnId, totals: { grand_total: "0", total: "0" } }), {
            ts: nowTs(),
          }),
          env as never,
        ),
      );
    await send("txn_fa");
    const alerts = () => callsTo(f, hook).map(([, init]) => JSON.parse(init?.body as string).text);
    expect(alerts()).toHaveLength(1);
    const text = alerts()[0] as string;
    expect(text).toContain("GRANDFATHER_EMAILS");
    expect(text).toContain("Paddle will not retry");
    expect(text).not.toContain("retries for up to 3 days");
    expect(text).not.toContain("txn_");
    expect(text).not.toContain("buyer@example.com");

    // A second transaction in the same slot is recorded but not alerted again.
    await send("txn_fb");
    expect(alerts()).toHaveLength(1);
    expect(env.LEDGER_KV.map.has("notice:live:free-unlisted:txn_fb")).toBe(true);

    // The other stage has its own slot.
    const empty = makeEnv({ ALERT_WEBHOOK_URL: hook });
    await captureLogs(() =>
      issuanceWorker.fetch(
        makeRequest(paidBody({ txnId: "txn_fc", totals: { grand_total: "0", total: "0" } }), {
          ts: nowTs(),
        }),
        empty as never,
      ),
    );
    expect(alerts()).toHaveLength(2);
    expect(alerts()[1]).toContain("GRANDFATHER_EMAILS is empty");
  });

  it("a Paddle network error or a non-JSON 200 is retryable (500 paddle-api), never dropped", async () => {
    for (const respond of [
      async () => {
        throw new TypeError("network");
      },
      async () => new Response("<html>oops</html>", { status: 200 }),
    ]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) =>
          String(input).startsWith("https://api.paddle.com/")
            ? respond()
            : new Response('{"id":"em_1"}', { status: 200 }),
        ),
      );
      const env = makeEnv();
      let status = 0;
      const stages = await captureLogs(async () => {
        status = (
          await issuanceWorker.fetch(makeRequest(paidBody(), { ts: nowTs() }), env as never)
        ).status;
      });
      expect(status).toBe(500);
      expect(stages).toEqual(["paddle-api"]);
      expect([...env.LEDGER_KV.map.keys()].filter((k) => k.startsWith("notice:"))).toEqual([]);
    }
  });

  it("SANDBOX_SIGNING_UNTIL must be a full zoned ISO timestamp; a date-only value is refused", () => {
    const now = Date.parse("2026-10-17T15:00:00Z");
    // Date-only parses as UTC midnight, so it is refused even when in range.
    expect(sandboxSigningAllowed("2026-10-18", now)).toBe(false);
    expect(sandboxSigningAllowed("2026-10-18T00:00", now)).toBe(false); // no zone
    expect(sandboxSigningAllowed("2026-10-17T14:59:59Z", now)).toBe(false); // past
    expect(sandboxSigningAllowed("2026-10-18T00:00:00Z", now)).toBe(true);
    expect(sandboxSigningAllowed("2026-10-18T00:00:00-04:00", now)).toBe(true);
    expect(sandboxSigningAllowed("2026-10-24T15:00:00Z", now)).toBe(true); // exactly 7 days
    expect(sandboxSigningAllowed("2026-10-24T15:00:01Z", now)).toBe(false);
  });

  it("PADDLE_PRICE_IDS ignores empty entries but still refuses a malformed one", () => {
    expect(parsePriceIds("pri_a,")).toEqual(["pri_a"]);
    expect(parsePriceIds("pri_a,, pri_b")).toEqual(["pri_a", "pri_b"]);
    expect(parsePriceIds(" , ")).toBeNull();
    expect(parsePriceIds("pri_a,PRI_b")).toBeNull();
    expect(parsePriceIds(undefined)).toBeNull();
  });

  it("a pdl_live_ key in a non-production Worker → 503 env mismatch, nothing minted", async () => {
    const fetchMock = routedFetch();
    vi.stubGlobal("fetch", fetchMock);
    const env = makeEnv({ TANDEM_ISSUANCE_ENV: "sandbox" });
    expect(
      (await issuanceWorker.fetch(makeRequest(paidBody(), { ts: nowTs() }), env as never)).status,
    ).toBe(503);
    expect(env.LEDGER_KV.map.size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("supportEmailProblem names the misconfiguration it found", () => {
    // Placeholder cases are the strings this repo actually ships (wrangler.toml
    // line 27, and the `noreply@yourdomain.com` RESEND_FROM example above it) —
    // not an invented list.
    expect(supportEmailProblem(undefined)).toBe("unset");
    expect(supportEmailProblem("")).toBe("unset");
    expect(supportEmailProblem("   \t ")).toBe("unset");
    expect(supportEmailProblem("REPLACE_WITH_SUPPORT_INBOX")).toBe("placeholder");
    expect(supportEmailProblem("replace_with_support_inbox")).toBe("placeholder");
    // A placeholder that IS address-shaped — the case a bare `@` check misses.
    expect(supportEmailProblem("support@yourdomain.com")).toBe("placeholder");
    expect(supportEmailProblem("Support <REPLACE_WITH_SUPPORT_INBOX>")).toBe("placeholder");
    expect(supportEmailProblem("support")).toBe("malformed");
    expect(supportEmailProblem("@tandem.ink")).toBe("malformed");
    expect(supportEmailProblem("support@")).toBe("malformed");
    expect(supportEmailProblem("support@tandem")).toBe("malformed"); // dotless domain
    expect(supportEmailProblem("sup port@tandem.ink")).toBe("malformed");
    // Valid, including the display-name form RESEND_FROM's own example uses —
    // an operator copying that shape across must not take issuance down.
    expect(supportEmailProblem("support@tandem.ink")).toBeNull();
    expect(supportEmailProblem("  support@tandem.ink  ")).toBeNull();
    expect(supportEmailProblem("Tandem Support <support@tandem.ink>")).toBeNull();
  });

  it("rejects an address too long to render inside the body's 72-column ceiling", () => {
    // Not a style rule. The address prints on its own line under a two-space
    // indent, directly beneath the wrapped base64 key. Push that line past 72
    // and an MTA re-encodes the body as quoted-printable, whose soft line break
    // truncates the key — the buyer's activation then fails with a valid
    // support address in the mail that broke it. The guard is the only thing
    // standing between `[vars]` and that line, so the bound belongs here.
    const longButValid =
      "Tandem Support (include your order id) <support@tandem-collab.example.com>";
    expect(longButValid.length).toBeGreaterThan(72 - 2);
    expect(supportEmailProblem(longButValid)).toBe("too-long");

    // Positive control on the same sample: the longest ACCEPTED value must
    // actually fit. Asserting only the rejection would pass with the ceiling
    // set to any number at all.
    const atCeiling = `${"a".repeat(70 - "@tandem.ink".length)}@tandem.ink`;
    expect(atCeiling).toHaveLength(72 - 2);
    expect(supportEmailProblem(atCeiling)).toBeNull();
    for (const line of licenseEmailText("QUJD", atCeiling).split("\n")) {
      expect(line.length).toBeLessThanOrEqual(72);
    }
    expect(supportEmailProblem(`a${atCeiling}`)).toBe("too-long");
  });

  it("the license email promises all future updates and no window or renewal (A5)", () => {
    // Joined so a reflow of the copy cannot split a phrase across lines.
    const text = licenseEmailText("QUJD", "support@tandem.ink").replace(/\s+/g, " ");
    expect(text).toContain("never expires");
    expect(text).toContain("includes all future updates");
    expect(text).not.toMatch(/first year|renew|one year|update window/i);
  });

  it("the license email links the Terms, the Refund Policy and Paddle's buyer support", () => {
    const text = licenseEmailText("QUJD", "support@tandem.ink");
    expect(text).toContain("https://tandem.ink/terms");
    expect(text).toContain("https://tandem.ink/refunds");
    expect(text).toContain("https://paddle.net");
  });

  it("the license email routes late pre-1.0 refund requests to the support address", () => {
    const text = licenseEmailText("QUJD", "support@tandem.ink").replace(/\s+/g, " ");
    expect(text).toContain("Bought before Tandem 1.0?");
    expect(text).toContain(
      "After the first 14 days, write to the support address given earlier, not Paddle.",
    );
    // "given earlier" is only true while the support address precedes the line.
    expect(text.indexOf("support@tandem.ink")).toBeLessThan(text.indexOf("Bought before"));
  });

  it("the license email is 7-bit ASCII", () => {
    const text = licenseEmailText("QUJD", "support@tandem.ink");
    const nonAscii = [...text].filter((ch) => (ch.codePointAt(0) as number) >= 0x80);
    expect(nonAscii).toEqual([]);
  });

  it("refuses a SUPPORT_EMAIL that is not printable ASCII, but not such a RESEND_FROM", () => {
    // SUPPORT_EMAIL is printed in the body, which must stay 7-bit; RESEND_FROM
    // is a header, where an encoded non-ASCII display name is legal.
    expect(supportEmailProblem(`Bry${String.fromCodePoint(0xe1)}n <support@tandem.ink>`)).toBe(
      "non-printable",
    );
    expect(supportEmailProblem("Tandem\tSupport <support@tandem.ink>")).toBe("non-printable");
    expect(supportEmailProblem("Bryan <support@tandem.ink>")).toBeNull();
    expect(resendFromProblem(`Bry${String.fromCodePoint(0xe1)}n <noreply@tandem.ink>`)).toBeNull();
  });

  it("prints the trimmed SUPPORT_EMAIL, so padding the check ignores never reaches the body", () => {
    // .trim() strips U+00A0 and U+FEFF as well as ASCII spaces; the check runs
    // on the trimmed value, so the body must print that value too.
    const padded = `${String.fromCodePoint(0xfeff)}   support@tandem.ink${String.fromCodePoint(0xa0)}`;
    expect(supportEmailProblem(padded)).toBeNull();
    expect(supportEmailValue(padded)).toBe("support@tandem.ink");
  });

  it("the license email speaks as one person and does not invite a reply under the key", () => {
    // Sales copy is in the licensor's singular voice, and a reply would quote
    // the key printed above the support line.
    const text = licenseEmailText("QUJD", "support@tandem.ink").replace(/\s+/g, " ");
    expect(text).toContain("-- Bryan Kolb");
    expect(text).not.toMatch(/\b(we|us|our|team)\b/i);
    expect(text).not.toMatch(/\breply\b/i);
    // The CLI route is the npm install's alone: the desktop bundle ships no
    // `tandem` command, and an npm CLI activates its own app-data directory.
    expect(text).toContain("If you installed Tandem with npm");
  });

  it("an unset RESEND_API_KEY → retryable 500, not a silent drop", async () => {
    vi.stubGlobal("fetch", routedFetch());
    const env = makeEnv({ RESEND_API_KEY: undefined });
    const res = await issuanceWorker.fetch(
      makeRequest(paidBody({ txnId: "txn_r" }), { ts: nowTs() }),
      env as never,
    );
    expect(res.status).toBe(500);
    expect(JSON.parse(env.LEDGER_KV.map.get("order:live:txn_r") as string).emailSent).toBe(false);
  });

  it("resendFromProblem names the misconfiguration, diverging only on length and printability", () => {
    expect(resendFromProblem(undefined)).toBe("unset");
    // The literal value shipped in infra/license-issuance-worker/wrangler.toml.
    expect(resendFromProblem("REPLACE_WITH_VERIFIED_SENDER")).toBe("placeholder");
    // The half-edited form: the toml's own example domain, left in place.
    expect(resendFromProblem("Tandem <noreply@yourdomain.com>")).toBe("placeholder");
    expect(resendFromProblem("noreply")).toBe("malformed");
    expect(resendFromProblem("Tandem <noreply@tandem.ink>")).toBeNull();

    // The one deliberate divergence. MAX_SUPPORT_EMAIL_LEN (70) exists because
    // SUPPORT_EMAIL is PRINTED in the email body under a two-space indent, and a
    // line over 72 columns invites an MTA to re-encode as quoted-printable,
    // whose soft break truncates the base64 key. RESEND_FROM is a header, never
    // rendered, so the cap would 503 a perfectly legal long display name.
    // The length is asserted rather than eyeballed — a hand-picked "long"
    // literal is easily under the cap, and then this pins nothing.
    const long = `Tandem Support (include your order id) <${"a".repeat(20)}@tandem.ink>`;
    expect(long.length).toBeGreaterThan(70); // MAX_SUPPORT_EMAIL_LEN
    expect(supportEmailProblem(long)).toBe("too-long");
    expect(resendFromProblem(long)).toBeNull();
  });

  it("isAlertable covers exactly dropped, noticed, email/paddle-api*/notice-write/ledger errors and the config stages", () => {
    expect(isAlertable({ result: "dropped", ts: 0 })).toBe(true);
    expect(isAlertable({ result: "noticed", ts: 0, notice: "refund-partial", ref: "adj_1" })).toBe(
      true,
    );
    for (const stage of [
      "email",
      "paddle-api",
      "paddle-api-auth",
      "notice-write",
      "ledger",
    ] as FailStage[]) {
      expect(isAlertable({ result: "error", ts: 0, stage })).toBe(true);
    }
    for (const stage of [
      "config",
      "config-support-email",
      "config-resend-from",
      "config-paddle-api-key",
      "config-price-ids",
      "config-env-mismatch",
      "config-sandbox-until",
      "config-sandbox-buyers",
    ] as FailStage[]) {
      expect(isAlertable({ result: "error", ts: 0, stage })).toBe(true);
    }
    for (const stage of ["unexpected", "blob-size", "delivery-check"] as FailStage[]) {
      expect(isAlertable({ result: "error", ts: 0, stage })).toBe(false);
    }
    expect(isAlertable({ result: "settled", ts: 0 })).toBe(false);
    expect(isAlertable({ result: "issued", ts: 0 })).toBe(false);
    expect(isAlertable({ result: "error", ts: 0, stage: "config-future" as FailStage })).toBe(
      false,
    );
  });

  it("a broken RESEND_FROM alerts via the webhook and NEVER via Resend", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        calls.push(String(input));
        return new Response("gone", { status: 404 });
      }),
    );
    const pending: Promise<unknown>[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await issuanceWorker.fetch(
        makeRequest(paidBody(), { ts: nowTs() }),
        makeEnv({
          RESEND_FROM: "REPLACE_WITH_VERIFIED_SENDER",
          ALERT_WEBHOOK_URL: "https://hooks.example/tandem",
          ALERT_EMAIL: "ops@tandem.test",
        }) as never,
        { waitUntil: (p: Promise<unknown>) => pending.push(p) } as never,
      );
      await Promise.all(pending);
    } finally {
      spy.mockRestore();
    }
    expect(calls).toEqual(["https://hooks.example/tandem"]);
  });

  // --- scheduled delivery check ---------------------------------------------
  // Paddle sends `next` even on the last page; only `has_more` says whether to
  // follow it.
  const lastPage = {
    pagination: {
      per_page: 150,
      next: "https://api.paddle.com/notifications?after=ntf_last",
      has_more: false,
    },
  };
  const morePage = (next = "https://api.paddle.com/notifications?after=ntf_p1") => ({
    pagination: { per_page: 150, next, has_more: true },
  });
  /** A destination in the shape Paddle's list-notification-settings returns:
   * `subscribed_events` is an array of objects keyed by `name`. */
  const destination = (o: Record<string, unknown> = {}) => ({
    id: "ntfset_1",
    type: "url",
    destination: "https://issuance.example/",
    traffic_source: "platform",
    active: true,
    subscribed_events: [
      { name: "transaction.completed", description: "", group: "Transaction" },
      { name: "adjustment.created", description: "", group: "Adjustment" },
    ],
    ...o,
  });
  function deliveryFetch(o: {
    failed?: unknown[];
    settings?: unknown[];
    status?: number;
    settingsStatus?: number;
    /** Bodies for successive notification-list requests, in order. */
    pages?: unknown[];
    /** HTTP status per successive notification-list request. */
    pageStatus?: number[];
  }) {
    let listCalls = 0;
    return vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/notifications?")) {
        const i = listCalls++;
        const body = o.pages ? o.pages[i] : { data: o.failed ?? [], meta: lastPage };
        return new Response(JSON.stringify(body), {
          status: o.pageStatus?.[i] ?? o.status ?? 200,
        });
      }
      if (url.endsWith("/notification-settings")) {
        return new Response(JSON.stringify({ data: o.settings ?? [destination()] }), {
          status: o.settingsStatus ?? o.status ?? 200,
        });
      }
      return new Response("{}", { status: 200 });
    });
  }
  const runScheduled = async (env: unknown) => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await issuanceWorker.scheduled({}, env as never);
    } finally {
      spy.mockRestore();
    }
  };

  it("scheduled: quiet when nothing failed and every destination is active", async () => {
    const f = deliveryFetch({});
    vi.stubGlobal("fetch", f);
    await runScheduled(makeEnv({ ALERT_WEBHOOK_URL: "https://hooks.example.com/dc" }));
    expect(
      callsTo(f, "https://api.paddle.com/notifications?status=failed,needs_retry"),
    ).toHaveLength(1);
    expect(callsTo(f, "https://hooks.example.com/dc")).toHaveLength(0);
  });

  it("scheduled: alerts on a failed notification, an inactive destination, or an API failure", async () => {
    for (const o of [
      { failed: [{ id: "ntf_1", status: "failed" }] },
      { settings: [destination({ active: false })] },
      { settings: [] }, // no destination at all
      { status: 401 },
      { settingsStatus: 500 }, // the settings endpoint failing on its own
    ]) {
      _resetAlertThrottleForTests();
      const f = deliveryFetch(o);
      vi.stubGlobal("fetch", f);
      await runScheduled(makeEnv({ ALERT_WEBHOOK_URL: "https://hooks.example.com/dc" }));
      const [alert] = callsTo(f, "https://hooks.example.com/dc");
      expect(alert, JSON.stringify(o)).toBeDefined();
      const text = JSON.parse(alert[1]?.body as string).text as string;
      expect(text).toContain("delivery check");
      expect(text).not.toContain("Paddle retries"); // the cron alert is about no one delivery
    }
  });

  it("scheduled: a Worker with no Paddle API key alerts rather than reading as healthy", async () => {
    _resetAlertThrottleForTests();
    const f = deliveryFetch({});
    vi.stubGlobal("fetch", f);
    await runScheduled(
      makeEnv({ ALERT_WEBHOOK_URL: "https://hooks.example.com/dc", PADDLE_API_KEY: undefined }),
    );
    expect(callsTo(f, "https://hooks.example.com/dc")).toHaveLength(1);
  });

  // --- delivery check: which failures are resolved (U12) ---------------------
  const HOOK = "https://hooks.example.com/dc";
  const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString();
  interface NoteOpts {
    eventId?: string;
    eventType?: string;
    txnId?: string;
    ageDays?: number;
    status?: string;
    payload?: unknown;
    id?: string;
    occurredAt?: unknown;
  }
  const failedNote = (o: NoteOpts = {}) => ({
    id: o.id ?? "ntf_dc",
    status: o.status ?? "failed",
    occurred_at: "occurredAt" in o ? o.occurredAt : daysAgo(o.ageDays ?? 1),
    payload:
      "payload" in o
        ? o.payload
        : {
            event_id: o.eventId ?? "evt_dc1",
            event_type: o.eventType ?? "transaction.completed",
            data: { id: o.txnId ?? "txn_dc1" },
          },
  });
  const adjustmentNote = (o: NoteOpts = {}) =>
    failedNote({ eventType: "adjustment.created", eventId: "evt_adj1", ...o });

  /** Runs `runDeliveryCheck` directly at NOW, after `seed` has written to the
   * env's LEDGER_KV. Returns whether it alerted and the fetch mock. */
  async function deliveryCheck(
    o: Parameters<typeof deliveryFetch>[0],
    seed: (kv: ReturnType<typeof makeKv>) => void = () => {},
    envOverrides: Record<string, unknown> = {},
  ) {
    _resetAlertThrottleForTests();
    const f = deliveryFetch(o);
    vi.stubGlobal("fetch", f);
    const env = makeEnv({ ALERT_WEBHOOK_URL: HOOK, ...envOverrides });
    seed(env.LEDGER_KV as ReturnType<typeof makeKv>);
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const alerted = await runDeliveryCheck(env as never, NOW);
      const hooks = callsTo(f, HOOK);
      expect(alerted).toBe(hooks.length === 1);
      const text = alerted ? (JSON.parse(hooks[0][1]?.body as string).text as string) : "";
      // The causes line, "" when quiet: every alert must name at least one.
      const causes = /^causes=(.*)$/m.exec(text)?.[1] ?? "";
      expect(alerted, "an alert with no causes line").toBe(causes !== "");
      return { alerted, f, text, causes };
    } finally {
      spy.mockRestore();
    }
  }
  const done =
    (...ids: string[]) =>
    (kv: ReturnType<typeof makeKv>) => {
      for (const id of ids) kv.map.set(`evt:live:${id}`, "done");
    };
  const order =
    (txnId: string, rec: Record<string, unknown>) => (kv: ReturnType<typeof makeKv>) => {
      kv.map.set(`order:live:${txnId}`, JSON.stringify(rec));
    };

  // --- delivery check: ignored $0 notices (#2350) -----------------------------
  const freeNotice =
    (...keys: string[]) =>
    (kv: ReturnType<typeof makeKv>) => {
      for (const k of keys) kv.map.set(k, "{}");
    };

  it("delivery check: a waiting free-unlisted or free-list-empty record alerts daily, with a count", async () => {
    const one = await deliveryCheck({}, freeNotice("notice:live:free-unlisted:txn_a"));
    expect(one.causes).toBe("free-notices");
    expect(one.text).toContain("ignored $0 orders waiting");
    expect(one.text).toContain("free_notices=1");
    expect(one.text).toContain("§1b step 4");
    expect(one.text).toContain("until it is deleted");
    // Not a failed-notification problem, so not pointed at Paddle's list.
    expect(one.text).not.toContain("Developer tools > Notifications");
    expect(one.text).not.toContain("txn_a");

    const two = await deliveryCheck(
      {},
      freeNotice("notice:live:free-unlisted:txn_a", "notice:live:free-list-empty:txn_b"),
    );
    expect(two.text).toContain("free_notices=2");
  });

  it("delivery check: free records are counted even with no Paddle key", async () => {
    const r = await deliveryCheck({}, freeNotice("notice:live:free-unlisted:txn_a"), {
      PADDLE_API_KEY: undefined,
    });
    expect(r.causes).toBe("cannot-run,free-notices");
    expect(r.text).toContain("free_notices=1");
    expect(r.text).toContain("Developer tools > Notifications"); // not free-only
  });

  it("delivery check: no records, or records only under the other mode, add no free-notices cause", async () => {
    expect((await deliveryCheck({})).alerted).toBe(false);
    const other = await deliveryCheck({}, freeNotice("notice:test:free-unlisted:txn_a"));
    expect(other.alerted).toBe(false);
    // Other notice stages are not counted (they are not this backstop's job).
    const dropped = await deliveryCheck({}, freeNotice("notice:live:dropped:evt_x"));
    expect(dropped.alerted).toBe(false);
  });

  it("delivery check: free notices combine with other causes; a page cap reads N+, a throw reads cannot-run", async () => {
    const mixed = await deliveryCheck(
      { failed: [failedNote()] },
      freeNotice("notice:live:free-unlisted:txn_a"),
    );
    expect(mixed.causes).toBe("unresolved,free-notices");
    expect(mixed.text).toContain("Developer tools > Notifications");
    expect(mixed.text).toContain("§1b step 4");

    const capped = await deliveryCheck({}, (kv) => {
      kv.map.set("notice:live:free-unlisted:txn_a", "{}");
      const list = kv.list.bind(kv);
      kv.list = async (o) => ({ ...(await list(o)), list_complete: false });
    });
    expect(capped.causes).toBe("free-notices");
    expect(capped.text).toContain("free_notices=1+");

    const broken = await deliveryCheck({}, (kv) => {
      kv.list = async () => {
        throw new Error("KV down");
      };
    });
    expect(broken.causes).toBe("cannot-run");

    // The runbook tells the operator this line marks a KV, not a Paddle, fault.
    _resetAlertThrottleForTests();
    vi.stubGlobal("fetch", deliveryFetch({}));
    const env = makeEnv({ ALERT_WEBHOOK_URL: HOOK });
    (env.LEDGER_KV as ReturnType<typeof makeKv>).list = async () => {
      throw new Error("KV down");
    };
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((l: string) => {
      lines.push(l);
    });
    try {
      await runDeliveryCheck(env as never, NOW);
    } finally {
      spy.mockRestore();
    }
    expect(lines.map((l) => JSON.parse(l))).toContainEqual({
      result: "error",
      ts: Math.floor(NOW / 1000),
      stage: "delivery-check",
      note: "free-notice-list-failed",
    });
  });

  it("delivery check: the URL carries from (89 days back) and per_page after status", async () => {
    const { f } = await deliveryCheck({});
    const [[url]] = callsTo(f, "https://api.paddle.com/notifications?");
    const from = encodeURIComponent(new Date(NOW - 89 * 86_400_000).toISOString());
    expect(String(url)).toBe(
      `https://api.paddle.com/notifications?status=failed,needs_retry&from=${from}&per_page=150`,
    );
  });

  it("delivery check: every failure carrying a completion marker → no alert", async () => {
    const notes = [failedNote(), adjustmentNote()];
    expect((await deliveryCheck({ failed: notes }, done("evt_dc1", "evt_adj1"))).alerted).toBe(
      false,
    );
    // Control: the same list with one marker missing does alert.
    expect((await deliveryCheck({ failed: notes }, done("evt_dc1"))).alerted).toBe(true);
  });

  it("delivery check: one unmarked failed sale → alert", async () => {
    expect((await deliveryCheck({ failed: [failedNote()] })).alerted).toBe(true);
  });

  it("delivery check: an unmarked needs_retry notification → alert", async () => {
    expect((await deliveryCheck({ failed: [failedNote({ status: "needs_retry" })] })).alerted).toBe(
      true,
    );
  });

  it("delivery check: an adjustment failure older than EVENT_TTL_S is ignored (#2340)", async () => {
    const days = EVENT_TTL_S / 86_400;
    expect((await deliveryCheck({ failed: [adjustmentNote({ ageDays: days + 1 })] })).alerted).toBe(
      false,
    );
    // Control: the same unmarked adjustment inside the window alerts.
    expect((await deliveryCheck({ failed: [adjustmentNote({ ageDays: days - 1 })] })).alerted).toBe(
      true,
    );
  });

  it("delivery check: a sale failure 60 days old and unresolved → alert", async () => {
    expect((await deliveryCheck({ failed: [failedNote({ ageDays: 60 })] })).alerted).toBe(true);
  });

  it("delivery check: a sale resolved by its ledger record with no marker → no alert", async () => {
    const base = {
      orderId: "txn_dc1",
      licenseId: "lic-dc",
      email: "buyer@example.com",
      type: "personal",
      createdAt: daysAgo(60),
      updateWindowEnd: null,
    };
    const note = failedNote({ ageDays: 60 });
    const sent = order("txn_dc1", { ...base, emailSent: true, refunded: false });
    expect((await deliveryCheck({ failed: [note] }, sent)).alerted).toBe(false);
    const refunded = order("txn_dc1", { ...base, emailSent: false, refunded: true });
    expect((await deliveryCheck({ failed: [note] }, refunded)).alerted).toBe(false);
    // Control: a record whose email never went out is still owed a human.
    const stuck = order("txn_dc1", { ...base, emailSent: false, refunded: false });
    expect((await deliveryCheck({ failed: [note] }, stuck)).alerted).toBe(true);
  });

  it("delivery check: a missing payload or an event id outside EVT_ID → alert", async () => {
    expect((await deliveryCheck({ failed: [failedNote({ payload: null })] })).alerted).toBe(true);
    // Even with a "done" marker sitting under that raw id.
    const bad = failedNote({ eventId: "EVT-not-paddle" });
    expect((await deliveryCheck({ failed: [bad] }, done("EVT-not-paddle"))).alerted).toBe(true);
  });

  it("delivery check: a ledger read that rejects → alert", async () => {
    const throwing = {
      ...makeKv(),
      get: async () => {
        throw new Error("KV: too many subrequests");
      },
    };
    const { alerted } = await deliveryCheck({ failed: [failedNote()] }, () => {}, {
      LEDGER_KV: throwing,
    });
    expect(alerted).toBe(true);
  });

  it("delivery check: follows has_more to a second page and resolves both", async () => {
    const { alerted, f } = await deliveryCheck(
      {
        pages: [
          { data: [failedNote()], meta: morePage() },
          { data: [adjustmentNote()], meta: lastPage },
        ],
      },
      done("evt_dc1", "evt_adj1"),
    );
    expect(alerted).toBe(false);
    const lists = callsTo(f, "https://api.paddle.com/notifications?");
    expect(lists.map(([u]) => String(u))[1]).toBe(
      "https://api.paddle.com/notifications?after=ntf_p1",
    );
  });

  it("delivery check: a page fetch that fails → alert", async () => {
    const { alerted } = await deliveryCheck(
      {
        pages: [{ data: [], meta: morePage() }, {}],
        pageStatus: [200, 500],
      },
      done(),
    );
    expect(alerted).toBe(true);
  });

  it("delivery check: has_more past the 2-page cap → alert, no third fetch", async () => {
    const { alerted, f } = await deliveryCheck({
      pages: [
        { data: [], meta: morePage() },
        { data: [], meta: morePage("https://api.paddle.com/notifications?after=ntf_p2") },
        { data: [], meta: lastPage },
      ],
    });
    expect(alerted).toBe(true);
    expect(callsTo(f, "https://api.paddle.com/notifications?")).toHaveLength(2);
  });

  it("delivery check: a `next` pointing at another origin is not fetched → alert", async () => {
    const { alerted, f } = await deliveryCheck({
      pages: [
        { data: [], meta: morePage("https://evil.example/notifications?after=x") },
        { data: [], meta: lastPage },
      ],
    });
    expect(alerted).toBe(true);
    expect(f.mock.calls.some(([u]) => String(u).startsWith("https://evil.example/"))).toBe(false);
  });

  it("delivery check: a page with no meta.pagination → alert", async () => {
    const { alerted } = await deliveryCheck({ pages: [{ data: [] }] });
    expect(alerted).toBe(true);
  });

  it("delivery check: markers are read under evt:live: in production and evt:test: otherwise", async () => {
    const note = [failedNote()];
    const testMarker = (kv: ReturnType<typeof makeKv>) => kv.map.set("evt:test:evt_dc1", "done");
    // Production (the default env) reads live, so a test-mode marker proves nothing.
    expect((await deliveryCheck({ failed: note }, done("evt_dc1"))).alerted).toBe(false);
    expect((await deliveryCheck({ failed: note }, testMarker)).alerted).toBe(true);
    const sandbox = { TANDEM_ISSUANCE_ENV: "sandbox" };
    expect((await deliveryCheck({ failed: note }, testMarker, sandbox)).alerted).toBe(false);
    expect((await deliveryCheck({ failed: note }, done("evt_dc1"), sandbox)).alerted).toBe(true);
  });

  it("scheduled: a delivery check that throws alerts rather than only logging", async () => {
    _resetAlertThrottleForTests();
    const f = deliveryFetch({});
    vi.stubGlobal("fetch", f);
    const env = makeEnv({ ALERT_WEBHOOK_URL: HOOK });
    // The first thing the check reads; a throw here escapes it entirely.
    Object.defineProperty(env, "PADDLE_API_KEY", {
      get() {
        throw new Error("boom");
      },
    });
    await runScheduled(env);
    expect(callsTo(f, HOOK)).toHaveLength(1);
    const text = JSON.parse(callsTo(f, HOOK)[0][1]?.body as string).text as string;
    expect(text).toContain("delivery check");
  });

  // --- review fixes (PR #2344) ----------------------------------------------
  const ack =
    (...ids: string[]) =>
    (kv: ReturnType<typeof makeKv>) => {
      for (const id of ids) kv.map.set(`ack:live:${id}`, "fulfilled by hand");
    };

  it("delivery check: an operator ack: key resolves a failure of any type", async () => {
    for (const note of [
      failedNote(), // a sale fulfilled by hand
      adjustmentNote(),
      failedNote({ eventType: "subscription.created", eventId: "evt_unknown1" }),
    ]) {
      const id = (note.payload as { event_id: string }).event_id;
      // Control: without the ack the same failure alerts.
      expect((await deliveryCheck({ failed: [note] })).alerted, id).toBe(true);
      expect((await deliveryCheck({ failed: [note] }, ack(id))).alerted, id).toBe(false);
    }
  });

  it("delivery check: an ack is read in the Worker's own mode", async () => {
    const testAck = (kv: ReturnType<typeof makeKv>) => kv.map.set("ack:test:evt_dc1", "x");
    expect((await deliveryCheck({ failed: [failedNote()] }, testAck)).alerted).toBe(true);
    const sandbox = { TANDEM_ISSUANCE_ENV: "sandbox" };
    expect((await deliveryCheck({ failed: [failedNote()] }, testAck, sandbox)).alerted).toBe(false);
  });

  it("delivery check: an unknown or missing event type never ages out", async () => {
    for (const eventType of ["subscription.created", "adjustment.renamed", undefined]) {
      const note = failedNote({ ageDays: 60, eventId: "evt_odd1" });
      (note.payload as Record<string, unknown>).event_type = eventType;
      expect((await deliveryCheck({ failed: [note] })).alerted, String(eventType)).toBe(true);
      expect((await deliveryCheck({ failed: [note] }, done("evt_odd1"))).alerted).toBe(false);
    }
    // Control: a known adjustment type of the same age does age out (#2340).
    expect((await deliveryCheck({ failed: [adjustmentNote({ ageDays: 60 })] })).alerted).toBe(
      false,
    );
  });

  it("delivery check: an adjustment with a missing or unparseable occurred_at → alert", async () => {
    for (const occurredAt of [undefined, "not a date", 12345]) {
      const note = adjustmentNote({ occurredAt });
      expect((await deliveryCheck({ failed: [note] })).alerted, String(occurredAt)).toBe(true);
    }
  });

  it("delivery check: a sale with a corrupt order record or a non-txn id → alert", async () => {
    const corrupt = (kv: ReturnType<typeof makeKv>) => kv.map.set("order:live:txn_dc1", "{nope");
    expect((await deliveryCheck({ failed: [failedNote()] }, corrupt)).alerted).toBe(true);
    const sent = order("TXN-dc1", { emailSent: true, refunded: false });
    expect(
      (await deliveryCheck({ failed: [failedNote({ txnId: "TXN-dc1" })] }, sent)).alerted,
    ).toBe(true);
  });

  it("delivery check: one unresolved note alerts whichever side of a resolved one it sits", async () => {
    const notes = [failedNote(), adjustmentNote()];
    expect((await deliveryCheck({ failed: notes }, done("evt_adj1"))).alerted).toBe(true);
    expect((await deliveryCheck({ failed: [...notes].reverse() }, done("evt_adj1"))).alerted).toBe(
      true,
    );
    // Control: both resolved → quiet.
    expect((await deliveryCheck({ failed: notes }, done("evt_adj1", "evt_dc1"))).alerted).toBe(
      false,
    );
  });

  it("delivery check: an unmarked note on page 2 is evaluated", async () => {
    const pages = () => [
      { data: [], meta: morePage() },
      { data: [failedNote({ id: "ntf_page2" })], meta: lastPage },
    ];
    expect((await deliveryCheck({ pages: pages() })).alerted).toBe(true);
    expect((await deliveryCheck({ pages: pages() }, done("evt_dc1"))).alerted).toBe(false);
  });

  it("delivery check: a lookalike-host `next` is not fetched → alert", async () => {
    for (const [key, next] of [
      ["pdl_live_apikey_test1", "https://api.paddle.com.evil.example/x"],
      ["pdl_sdbx_apikey_test1", "https://sandbox-api.paddle.com.evil.example/x"],
      // A live-host link handed to a sandbox key is also off its own host.
      ["pdl_sdbx_apikey_test1", "https://api.paddle.com/notifications?after=x"],
    ]) {
      const { alerted, f } = await deliveryCheck(
        {
          pages: [
            { data: [], meta: morePage(next) },
            { data: [], meta: lastPage },
          ],
        },
        () => {},
        { PADDLE_API_KEY: key },
      );
      expect(alerted, next).toBe(true);
      expect(f.mock.calls.some(([u]) => String(u) === next)).toBe(false);
    }
    // Control: the sandbox host's own link is followed.
    const own = "https://sandbox-api.paddle.com/notifications?after=x";
    const { alerted, f } = await deliveryCheck(
      {
        pages: [
          { data: [], meta: morePage(own) },
          { data: [], meta: lastPage },
        ],
      },
      () => {},
      { PADDLE_API_KEY: "pdl_sdbx_apikey_test1" },
    );
    expect(alerted).toBe(false);
    expect(f.mock.calls.some(([u]) => String(u) === own)).toBe(true);
  });

  it("delivery check: the alert names the unresolved count and the first ntf_ id", async () => {
    const notes = [
      failedNote({ id: "ntf_first" }),
      failedNote({ id: "ntf_second", eventId: "evt_dc2", txnId: "txn_dc2" }),
      adjustmentNote({ id: "ntf_ok" }),
    ];
    const { text } = await deliveryCheck({ failed: notes }, done("evt_adj1"));
    expect(text).toContain("unresolved=2 first=ntf_first");
    // Falls back to the event id when the notification id is not Paddle-shaped.
    const odd = failedNote({ id: "not-an-id" });
    expect((await deliveryCheck({ failed: [odd] })).text).toContain("unresolved=1 first=evt_dc1");
    // A destination problem alone carries no count line.
    const dest = await deliveryCheck({ settings: [destination({ active: false })] });
    expect(dest.text).toContain("delivery check");
    expect(dest.text).not.toContain("unresolved=");
  });

  it("delivery check: the alert names every cause that applies", async () => {
    const unresolved = await deliveryCheck({ failed: [failedNote()] });
    expect(unresolved.causes).toBe("unresolved");
    const dest = await deliveryCheck({ settings: [destination({ active: false })] });
    expect(dest.causes).toBe("destination");
    // Both at once: both are named.
    const both = await deliveryCheck({
      failed: [failedNote()],
      settings: [destination({ traffic_source: "simulation" })],
    });
    expect(both.causes).toBe("destination,unresolved");
    // No key: cannot-run alone.
    const noKey = await deliveryCheck({}, () => {}, { PADDLE_API_KEY: undefined });
    expect(noKey.causes).toBe("cannot-run");
    // The list fails but settings load: cannot-run, and our destination is
    // still judged.
    const listFails = await deliveryCheck({
      pages: [{}],
      pageStatus: [500],
      settings: [destination({ active: false })],
    });
    expect(listFails.causes).toBe("cannot-run,destination");
    // Settings fail but the list loads: the unresolved note is still counted.
    const settingsFail = await deliveryCheck({ failed: [failedNote()], settingsStatus: 500 });
    expect(settingsFail.causes).toBe("cannot-run,unresolved");
    // A page cap overrun is cannot-run too.
    const capped = await deliveryCheck({
      pages: [
        { data: [], meta: morePage() },
        { data: [], meta: morePage("https://api.paddle.com/notifications?after=ntf_p2") },
      ],
    });
    expect(capped.causes).toBe("cannot-run");
  });

  it("scheduled: a thrown check alerts with cause cannot-run", async () => {
    _resetAlertThrottleForTests();
    const f = deliveryFetch({});
    vi.stubGlobal("fetch", f);
    const env = makeEnv({ ALERT_WEBHOOK_URL: HOOK });
    Object.defineProperty(env, "PADDLE_API_KEY", {
      get() {
        throw new Error("boom");
      },
    });
    await runScheduled(env);
    const text = JSON.parse(callsTo(f, HOOK)[0][1]?.body as string).text as string;
    expect(text).toMatch(/^causes=cannot-run$/m);
  });

  it("PADDLE_NOTIFICATION_SETTING_ID is not a webhook guard: unset, a sale still issues", async () => {
    vi.stubGlobal("fetch", routedFetch());
    const env = makeEnv({ PADDLE_NOTIFICATION_SETTING_ID: undefined });
    const res = await issuanceWorker.fetch(
      makeRequest(paidBody({ txnId: "txn_nopin" }), { ts: nowTs() }),
      env as never,
    );
    expect(res.status).toBe(200);
    expect(env.LEDGER_KV.map.has("order:live:txn_nopin")).toBe(true);
  });

  it("delivery check: passes only when OUR pinned destination delivers sales", async () => {
    // Quiet, or else an alert whose only cause is `destination`.
    const quiet = async (settings: unknown[], env: Record<string, unknown> = {}) => {
      const { alerted, causes } = await deliveryCheck({ settings }, () => {}, env);
      if (alerted) expect(causes).toBe("destination");
      return !alerted;
    };
    // traffic_source: only real-sale traffic counts.
    expect(await quiet([destination({ traffic_source: "all" })])).toBe(true);
    expect(await quiet([destination({ traffic_source: "simulation" })])).toBe(false);
    expect(await quiet([destination({ traffic_source: undefined })])).toBe(false);
    // The pinned entry (ntfset_1, makeEnv's PADDLE_NOTIFICATION_SETTING_ID) good → quiet.
    expect(await quiet([destination()])).toBe(true);
    expect(await quiet([destination({ id: "ntfset_other" }), destination()])).toBe(true);
    // Ours deactivated beside another good destination → alert: the other one
    // is not where Paddle sends this Worker's sales.
    expect(await quiet([destination({ active: false }), destination({ id: "ntfset_2" })])).toBe(
      false,
    );
    // Ours missing from the list → alert.
    expect(await quiet([destination({ id: "ntfset_2" })])).toBe(false);
    // The var unset, malformed or still the placeholder → alert, never skipped.
    for (const id of [
      undefined,
      "",
      "REPLACE_WITH_NOTIFICATION_SETTING_ID",
      "ntfset_",
      "NTFSET_1",
    ]) {
      expect(await quiet([destination()], { PADDLE_NOTIFICATION_SETTING_ID: id }), String(id)).toBe(
        false,
      );
    }
    expect(await quiet([destination({ active: "true" })])).toBe(false);
    expect(await quiet([destination({ active: undefined })])).toBe(false);
    expect(await quiet([destination({ type: "email" })])).toBe(false);
    expect(
      await quiet([destination({ subscribed_events: [{ name: "adjustment.created" }] })]),
    ).toBe(false);
    // Event names as bare strings are not Paddle's shape and do not count.
    expect(await quiet([destination({ subscribed_events: ["transaction.completed"] })])).toBe(
      false,
    );
    expect(await quiet([destination({ subscribed_events: undefined })])).toBe(false);
    expect(await quiet([])).toBe(false);
  });

  it("scheduled: a second throw inside the throttle window still alerts", async () => {
    _resetAlertThrottleForTests();
    const f = deliveryFetch({});
    vi.stubGlobal("fetch", f);
    const env = makeEnv({ ALERT_WEBHOOK_URL: HOOK });
    Object.defineProperty(env, "PADDLE_API_KEY", {
      get() {
        throw new Error("boom");
      },
    });
    await runScheduled(env);
    await runScheduled(env);
    expect(callsTo(f, HOOK)).toHaveLength(2);
  });

  it("scheduled: resolves even when the alert for a thrown check throws too", async () => {
    _resetAlertThrottleForTests();
    vi.stubGlobal("fetch", deliveryFetch({}));
    const env = makeEnv({});
    const boom = {
      get() {
        throw new Error("boom");
      },
    };
    Object.defineProperty(env, "PADDLE_API_KEY", boom);
    Object.defineProperty(env, "ALERT_WEBHOOK_URL", boom);
    await expect(runScheduled(env)).resolves.toBeUndefined();
  });

  /**
   * #2710: a failed or cancelled alert must not silence the next one. A claim
   * is a one-minute lease; only a DELIVERED send (either channel) extends it to
   * five minutes. Only `Date` is faked, so `AbortSignal.timeout` and promise
   * settlement stay real.
   */
  describe("the alert throttle: lease, then confirm (#2710)", () => {
    const MIN = 60_000;
    type HookAnswer = (init: RequestInit | undefined) => Promise<Response>;
    const ok: HookAnswer = async () => new Response("ok", { status: 200 });
    const at = (ms: number) => vi.setSystemTime(NOW + ms);

    beforeEach(() => {
      _resetAlertThrottleForTests();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NOW);
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      _setAlertFetchTimeoutForTests();
    });

    /** `base` for every URL but the webhook, which `hook` answers. */
    function withHook(
      base: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
      hook: HookAnswer,
      hookUrl = HOOK,
    ) {
      const calls: RequestInit[] = [];
      const f = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === hookUrl) {
          calls.push(init ?? {});
          return hook(init);
        }
        return base(input, init);
      });
      return { f, calls };
    }

    /** One webhook that fails at `paddle-api-auth` (an alertable stage),
     *  through the real default export. The waitUntil promises are returned
     *  un-awaited, so a never-settling send can be modelled. */
    async function sale(
      hook: HookAnswer,
      o: { env?: Record<string, unknown>; resend?: number; hookUrl?: string } = {},
    ) {
      const hookUrl = o.hookUrl ?? HOOK;
      const m = withHook(routedFetch({ paddle: 401, resend: o.resend }), hook, hookUrl);
      vi.stubGlobal("fetch", m.f);
      vi.spyOn(console, "log").mockImplementation(() => {});
      const pending: Promise<unknown>[] = [];
      const res = await issuanceWorker.fetch(
        makeRequest(paidBody(), { ts: nowTs() }),
        makeEnv({ ALERT_WEBHOOK_URL: hookUrl, ...o.env }) as never,
        { waitUntil: (p: Promise<unknown>) => pending.push(p) } as never,
      );
      expect(res.status).toBe(500);
      return { ...m, settled: () => Promise.all(pending) };
    }

    it("a delivered alert holds the key for five minutes", async () => {
      await (await sale(ok)).settled();
      at(4 * MIN);
      const inside = await sale(ok);
      await inside.settled();
      expect(inside.calls).toHaveLength(0);
      at(5 * MIN + 1);
      const after = await sale(ok);
      await after.settled();
      expect(after.calls).toHaveLength(1);
    });

    for (const [label, hook, extra] of [
      ["a webhook 5xx", async () => new Response("down", { status: 503 }), {}],
      [
        "a webhook throw",
        async () => {
          throw new Error("ECONNRESET");
        },
        {},
      ],
      [
        "both channels failing",
        async () => new Response("down", { status: 503 }),
        { env: { ALERT_EMAIL: "ops@example.com" }, resend: 500 },
      ],
    ] as [string, HookAnswer, Parameters<typeof sale>[1]][]) {
      it(`${label} holds the key for one minute only`, async () => {
        await (await sale(hook, extra)).settled();
        at(30_000);
        const inside = await sale(ok);
        await inside.settled();
        expect(inside.calls).toHaveLength(0);
        at(MIN + 1);
        const after = await sale(ok);
        await after.settled();
        expect(after.calls).toHaveLength(1);
      });
    }

    it("a CANCELLED send (it never settles) does not silence the next alert past a minute", async () => {
      // The mock ignores the signal and the timeout is far above this test's
      // span, so the send truly never settles, as when the runtime cancels it.
      _setAlertFetchTimeoutForTests(10 * MIN);
      const hung = await sale(() => new Promise<Response>(() => {}));
      expect(hung.calls).toHaveLength(1);
      at(30_000);
      expect((await sale(ok)).calls).toHaveLength(0);
      at(MIN + 1);
      const after = await sale(ok);
      await after.settled();
      expect(after.calls).toHaveLength(1);
    });

    it("a stale confirm cannot shorten a later claim's slot", async () => {
      // A hangs; its lease lapses; B claims at +2 min and is delivered (slot
      // to +7 min); then A is delivered. Had A's confirm landed, the slot
      // would end at +5 min.
      _setAlertFetchTimeoutForTests(10 * MIN);
      let releaseA: (r: Response) => void = () => {};
      const a = await sale(
        () =>
          new Promise<Response>((resolve) => {
            releaseA = resolve;
          }),
      );
      at(2 * MIN);
      const b = await sale(ok);
      await b.settled();
      expect(b.calls).toHaveLength(1);
      releaseA(new Response("ok", { status: 200 }));
      await a.settled();
      at(5 * MIN + 30_000);
      const probe = await sale(ok);
      await probe.settled();
      expect(probe.calls).toHaveLength(0);
    });

    it("every alert fetch carries an AbortSignal, and a hung webhook falls through to email", async () => {
      _setAlertFetchTimeoutForTests(20);
      const out = await sale(
        (init) =>
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          }),
        { env: { ALERT_EMAIL: "ops@example.com" } },
      );
      await out.settled();
      expect(out.calls[0].signal).toBeInstanceOf(AbortSignal);
      const emails = out.f.mock.calls.filter(
        ([u]) => String(u) === "https://api.resend.com/emails",
      );
      expect(emails).toHaveLength(1);
      expect(emails[0][1]?.signal).toBeInstanceOf(AbortSignal);
    });

    it("ntfy.sh gets plain text and a Title header; other hosts keep JSON {text}", async () => {
      const ntfy = "https://ntfy.sh/example-topic";
      const out = await sale(ok, { hookUrl: ntfy });
      await out.settled();
      const headers = new Headers(out.calls[0].headers);
      expect(headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
      expect(headers.get("Title")).toBe("Tandem issuance: paddle-api-auth");
      expect(out.calls[0].body as string).toContain("stage=paddle-api-auth");

      _resetAlertThrottleForTests();
      const other = await sale(ok);
      await other.settled();
      expect(JSON.parse(other.calls[0].body as string).text).toContain("stage=paddle-api-auth");
      // The helper the Worker uses, at the size limit.
      // The leading ASCII byte puts each two-byte U+00E9 at an odd offset, so a
      // byte-wise cut at the (even) budget would split one into U+FFFD.
      const long = "a" + String.fromCodePoint(0xe9).repeat(3_000);
      const cut = webhookRequest(ntfy, "t", long).body as string;
      expect(new TextEncoder().encode(cut).length).toBeLessThanOrEqual(3_900);
      expect(cut.endsWith("[truncated]")).toBe(true);
      expect(cut.includes(String.fromCodePoint(0xfffd))).toBe(false);
      expect(truncateUtf8("short", 3_900)).toBe("short");
    });

    it("a bypassing delivery-check alert does not touch a held lease", async () => {
      // The first check's webhook fails, so it holds a one-minute LEASE. The
      // throw-path alert at +30 s bypasses and is delivered; it holds no claim,
      // so it must not extend the lease into a five-minute slot.
      let hookOk = false;
      const m = withHook(deliveryFetch({ settings: [] }), async () =>
        hookOk ? new Response("ok") : new Response("down", { status: 503 }),
      );
      vi.stubGlobal("fetch", m.f);
      vi.spyOn(console, "log").mockImplementation(() => {});
      const env = makeEnv({ ALERT_WEBHOOK_URL: HOOK });
      expect(await runDeliveryCheck(env as never, NOW)).toBe(true);
      hookOk = true;
      at(30_000);
      const broken = makeEnv({ ALERT_WEBHOOK_URL: HOOK });
      Object.defineProperty(broken, "PADDLE_API_KEY", {
        get() {
          throw new Error("boom");
        },
      });
      await issuanceWorker.scheduled({}, broken as never);
      expect(m.calls).toHaveLength(2);
      at(MIN + 1);
      expect(await runDeliveryCheck(env as never, NOW + MIN + 1)).toBe(true);
      expect(m.calls).toHaveLength(3);
    });

    it("a throw while sending a delivery-check alert holds the key for one minute only", async () => {
      const m = withHook(deliveryFetch({ settings: [] }), ok);
      vi.stubGlobal("fetch", m.f);
      vi.spyOn(console, "log").mockImplementation(() => {});
      let throws = true;
      const env = makeEnv({});
      Object.defineProperty(env, "ALERT_WEBHOOK_URL", {
        get() {
          if (throws) throw new Error("boom");
          return HOOK;
        },
      });
      await expect(runDeliveryCheck(env as never, NOW)).rejects.toThrow("boom");
      throws = false;
      at(30_000);
      expect(await runDeliveryCheck(env as never, NOW + 30_000)).toBe(false);
      at(MIN + 1);
      expect(await runDeliveryCheck(env as never, NOW + MIN + 1)).toBe(true);
      expect(m.calls).toHaveLength(1);
    });
  });
});

describe("handleIssuance: a revoke with no order record always alerts (#2673)", () => {
  const fullItems = [{ item_id: "txnitm_x", type: "full", amount: "4798" }];

  // The class check: every documented action × status × type, with and
  // without full items, against an empty ledger. Whatever path a future
  // action takes, writing an `order:` record (a tombstone) without an alerted
  // notice fails here, with no list to keep in step.
  for (const action of ADJ_ACTIONS) {
    for (const status of ADJ_STATUSES) {
      for (const type of ADJ_TYPES) {
        for (const items of [undefined, fullItems]) {
          const label = `${action}/${status}/${type}${items ? " with full items" : ""}`;
          it(`${label}: a tombstone is never written silently`, async () => {
            const deps = baseDeps();
            const res = await handleIssuance(
              makeRequest(refundBody({ eventId: "evt_cls", action, status, type, items })),
              deps,
            );
            expect(res.status).toBe(200);
            const wroteOrder = [...deps.ledgerKv.map.keys()].some((k) => k.startsWith("order:"));
            if (wroteOrder) {
              expect(lastLog(deps).result).toBe("noticed");
              expect(isAlertable(lastLog(deps) as never)).toBe(true);
              expect(ledgerRec(deps)).toMatchObject({ licenseId: "", refunded: true });
            }
            expect(lastLog(deps).result).not.toBe("revoked");
          });
        }
      }
    }
  }

  for (const [action, type, stage] of [
    ["refund", "full", "refund-unmatched"],
    ["credit", "full", "credit-unmatched"],
    ["chargeback", "full", "chargeback-unmatched"],
    ["chargeback", "partial", "chargeback-unmatched"],
  ] as const) {
    it(`top-level ${action}/${type} with no record → tombstone plus alerted ${stage}; a later purchase mints nothing`, async () => {
      const deps = baseDeps();
      const res = await handleIssuance(
        makeRequest(refundBody({ eventId: "evt_tl", action, type })),
        deps,
      );
      expect(res.status).toBe(200);
      expect(lastLog(deps)).toMatchObject({ result: "noticed", notice: stage, ref: "adj_1" });
      expect(isAlertable(lastLog(deps) as never)).toBe(true);
      expect(deps.ledgerKv.map.has(`notice:live:${stage}:adj_1`)).toBe(true);
      expect(deps.ledgerKv.map.get("evt:live:evt_tl")).toBe("done");
      expect(ledgerRec(deps)).toMatchObject({ orderId: "txn_1", licenseId: "", refunded: true });
      expect(deps.entitlementKv.map.size).toBe(0);

      await handleIssuance(makeRequest(paidBody({ eventId: "evt_late" })), deps);
      expect(lastLog(deps)).toEqual({ result: "duplicate", ts: NOW / 1000 });
      expect(deps.entitlementKv.map.size).toBe(0);
      expect(deps.sendEmail).not.toHaveBeenCalled();
    });
  }

  it("top-level: the notice write fails → 500; the redelivery finds the tombstone and alerts again, not a silent revoke", async () => {
    const deps = baseDeps();
    const realPut = deps.ledgerKv.put.bind(deps.ledgerKv);
    let down = true;
    deps.ledgerKv.put = async (k, v, o) => {
      if (down && k.startsWith("notice:")) throw new Error("KV down");
      return realPut(k, v, o);
    };
    const adj = refundBody({ eventId: "evt_tnw" });
    expect((await handleIssuance(makeRequest(adj), deps)).status).toBe(500);
    expect(ledgerRec(deps)).toMatchObject({ licenseId: "", refunded: true });
    expect(deps.ledgerKv.map.has("evt:live:evt_tnw")).toBe(false);

    down = false;
    expect((await handleIssuance(makeRequest(adj), deps)).status).toBe(200);
    expect(lastLog(deps)).toMatchObject({ result: "noticed", notice: "refund-unmatched" });
    expect(isAlertable(lastLog(deps) as never)).toBe(true);
    expect(deps.ledgerKv.map.get("evt:live:evt_tnw")).toBe("done");
    expect(ledgerRec(deps)).toMatchObject({ licenseId: "", refunded: true });
  });

  it("a chargeback after a refund tombstone alerts once more, under its own adjustment", async () => {
    const deps = baseDeps();
    await handleIssuance(makeRequest(refundBody({ eventId: "evt_r" })), deps);
    await handleIssuance(
      makeRequest(refundBody({ eventId: "evt_cb", adjId: "adj_2", action: "chargeback" })),
      deps,
    );
    expect(lastLog(deps)).toMatchObject({ notice: "chargeback-unmatched", ref: "adj_2" });
    expect(deps.ledgerKv.map.has("notice:live:refund-unmatched:adj_1")).toBe(true);
    expect(deps.ledgerKv.map.has("notice:live:chargeback-unmatched:adj_2")).toBe(true);
  });

  it("no record but an indexed license (a mint racing the refund): the tombstone sweep revokes it", async () => {
    const deps = baseDeps();
    deps.ledgerKv.map.set("txnlic:live:txn_1:lic-raced", "");
    await handleIssuance(makeRequest(refundBody({ eventId: "evt_sw" })), deps);
    expect(lastLog(deps).notice).toBe("refund-unmatched");
    expectRevoked(deps, "lic-raced");
  });

  it("a record that exists still revokes with no notice", async () => {
    const deps = baseDeps();
    await handleIssuance(makeRequest(paidBody({ eventId: "evt_p" })), deps);
    const licenseId = ledgerRec(deps).licenseId;
    await handleIssuance(makeRequest(refundBody({ eventId: "evt_rv" })), deps);
    expect(lastLog(deps)).toEqual({ result: "revoked", ts: NOW / 1000 });
    expectRevoked(deps, licenseId);
  });

  const src = readFileSync(
    new URL("../../infra/license-issuance-worker/src/worker.ts", import.meta.url),
    "utf8",
  );

  it("refundTombstone has exactly one caller (revokeUnmatched), so no path can tombstone without the notice", () => {
    const calls = src.match(/(?<!function )refundTombstone\(/g) ?? [];
    expect(calls).toHaveLength(1);
    const body = src.slice(src.indexOf("async function revokeUnmatched("));
    expect(body.slice(0, body.indexOf("\n}\n"))).toContain("refundTombstone(");
  });

  it("the chargeback-unmatched text does not tell the operator to undo the tombstone for a partial", () => {
    const m = src.match(/"chargeback-unmatched":\s*\n?\s*"([^"]*)"/);
    expect(m).not.toBeNull();
    expect(m?.[1]).not.toMatch(/undo the tombstone|partial/);
  });

  for (const stage of ["refund-unmatched", "credit-unmatched", "chargeback-unmatched"]) {
    it(`the ${stage} text covers a found tombstone and names the txnlic sweep`, () => {
      const m = src.match(new RegExp(`"${stage}":\\s*\\n?\\s*"([^"]*)"`));
      expect(m?.[1]).toMatch(/only a refund tombstone/);
      expect(m?.[1]).toMatch(/txnlic: index was revoked/);
    });
  }
});
