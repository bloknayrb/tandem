import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toBulkPut } from "../../infra/license-issuance-worker/scripts/ledger-restore.mjs";
import issuanceWorker, {
  _resetAlertThrottleForTests,
  backupKeyDay,
  backupObjectKey,
  checkTodaysBackup,
  DEFAULT_BACKUP_RETENTION_DAYS,
  DELIVERY_CHECK_CRON,
  exportLedger,
  LEDGER_BACKUP_CRON,
  parseRetentionDays,
  pruneBackups,
  type R2BucketLike,
  runLedgerBackup,
  scheduledLedgerBackup,
} from "../../infra/license-issuance-worker/src/worker.js";

const RESTORE_SCRIPT = fileURLToPath(
  new URL("../../infra/license-issuance-worker/scripts/ledger-restore.mjs", import.meta.url),
);

// Daily LEDGER_KV backup to R2 (ops §6, #2662).

const DAY_MS = 86_400_000;

/** Whether a mocked fetch went to Paddle's API: compares the parsed host, not a
 *  substring of the URL (CodeQL js/incomplete-url-substring-sanitization). */
const PADDLE_API_HOSTS = new Set(["api.paddle.com", "sandbox-api.paddle.com"]);
const isPaddleApi = (u: unknown): boolean => {
  try {
    return PADDLE_API_HOSTS.has(new URL(String(u)).hostname);
  } catch {
    return false;
  }
};
// 2026-12-04T04:00:00Z, when the backup cron fires.
const NOW = Date.UTC(2026, 11, 4, 4, 0, 0);
const EMAIL = "buyer@example.com";

type Entry = { name: string; value: string; expiration?: number };

/** LEDGER_KV with a real cursor: `pageSize` keys per list page, sorted, and a
 *  bulk get that refuses more than 100 keys as the runtime does. */
function makeLedgerKv(entries: Entry[], pageSize = 1000) {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : 1));
  const byName = new Map(sorted.map((e) => [e.name, e]));
  const listCalls: (string | undefined)[] = [];
  const getBatches: string[][] = [];
  const kv = {
    listCalls,
    getBatches,
    /** Keys deleted after listing, to model an `evt:` marker expiring mid-run. */
    vanish: new Set<string>(),
    failList: false,
    async list({ cursor }: { prefix: string; cursor?: string }) {
      listCalls.push(cursor);
      if (kv.failList) throw new Error(`KV down: ${EMAIL}`);
      const start = cursor ? Number(cursor) : 0;
      const page = sorted.slice(start, start + pageSize);
      const end = start + page.length;
      const done = end >= sorted.length;
      return {
        keys: page.map((e) => ({
          name: e.name,
          ...(e.expiration !== undefined ? { expiration: e.expiration } : {}),
        })),
        list_complete: done,
        ...(done ? {} : { cursor: String(end) }),
      };
    },
    async get(keys: string[] | string, _type?: "text") {
      if (!Array.isArray(keys)) throw new Error("backup must use bulk get");
      if (keys.length > 100) throw new Error("bulk get takes at most 100 keys");
      getBatches.push(keys);
      return new Map(
        keys.map((k) => [k, kv.vanish.has(k) ? null : (byName.get(k)?.value ?? null)] as const),
      );
    },
    async put() {
      throw new Error("the backup never writes to LEDGER_KV");
    },
    async delete() {
      throw new Error("the backup never deletes from LEDGER_KV");
    },
  };
  return kv;
}

/** An R2 bucket with `pageSize` objects per list page. */
function makeBucket(keys: string[] = [], pageSize = 1000) {
  const objects = new Map<string, string>(keys.map((k) => [k, "old"]));
  const b = {
    objects,
    puts: [] as { key: string; value: string; contentType?: string }[],
    deleteCalls: [] as string[][],
    failPut: false,
    failList: false,
    failHead: false,
    heads: [] as string[],
    async put(key: string, value: string, options?: { httpMetadata?: { contentType?: string } }) {
      if (b.failPut) throw new Error("R2 put failed");
      b.puts.push({ key, value, contentType: options?.httpMetadata?.contentType });
      objects.set(key, value);
      return { size: Buffer.byteLength(value, "utf-8") };
    },
    async head(key: string): Promise<unknown | null> {
      b.heads.push(key);
      if (b.failHead) throw new Error("R2 head failed");
      return objects.has(key) ? { key } : null;
    },
    async list({ prefix, cursor }: { prefix: string; cursor?: string }) {
      if (b.failList) throw new Error("R2 list failed");
      const all = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = all.slice(start, start + pageSize);
      const end = start + page.length;
      const truncated = end < all.length;
      return {
        objects: page.map((key) => ({ key })),
        truncated,
        ...(truncated ? { cursor: String(end) } : {}),
      };
    },
    async delete(ks: string[]) {
      b.deleteCalls.push(ks);
      for (const k of ks) objects.delete(k);
    },
  };
  return b satisfies R2BucketLike;
}

const dayKey = (daysAgo: number) => backupObjectKey(NOW - daysAgo * DAY_MS);

const order = {
  orderId: "txn_01abc",
  licenseId: "lic-1",
  email: EMAIL,
  emailSent: true,
  refunded: false,
};
const ledger: Entry[] = [
  { name: "order:live:txn_01abc", value: JSON.stringify(order) },
  { name: "evt:live:evt_01", value: "done", expiration: 1_800_000_000 },
  { name: "ack:live:evt_02", value: "2026-12-01 replayed" },
  { name: "notice:live:dropped:evt_03", value: JSON.stringify({ at: 1 }) },
  { name: "txnlic:live:txn_01abc:lic-1", value: "1" },
];

function makeEnv(o: Record<string, unknown> = {}) {
  return {
    LEDGER_KV: makeLedgerKv(ledger),
    LEDGER_BACKUP: makeBucket(),
    ALERT_WEBHOOK_URL: "https://hooks.example.com/ops",
    PADDLE_API_KEY: "pdl_live_apikey_test1",
    ...o,
  };
}

let fetchMock: ReturnType<typeof vi.fn>;
let logs: string[];
beforeEach(() => {
  _resetAlertThrottleForTests();
  fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  logs = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => {
    logs.push(line);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const alertBodies = () =>
  fetchMock.mock.calls
    .filter(([u]) => String(u) === "https://hooks.example.com/ops")
    .map(([, init]) => String((init as RequestInit).body));

describe("backup: the export", () => {
  it("follows the KV list cursor across pages and reads in bulk batches of at most 100", async () => {
    const many: Entry[] = Array.from({ length: 250 }, (_, i) => ({
      name: `order:live:txn_${String(i).padStart(4, "0")}`,
      value: JSON.stringify({ n: i }),
    }));
    const kv = makeLedgerKv(many, 120);
    const lines = await exportLedger(kv as never);
    expect(kv.listCalls).toEqual([undefined, "120", "240"]);
    expect(kv.getBatches.map((b) => b.length)).toEqual([100, 20, 100, 20, 10]);
    expect(lines).toHaveLength(250);
    expect(lines.map((l) => JSON.parse(l).key)).toEqual(many.map((e) => e.name));
  });

  it("writes one {key, value} object per key, objects as JSON and everything else raw", async () => {
    const lines = await exportLedger(makeLedgerKv(ledger, 2) as never);
    const parsed = lines.map((l) => JSON.parse(l));
    const byKey = Object.fromEntries(parsed.map((p) => [p.key, p]));
    expect(byKey["order:live:txn_01abc"]).toEqual({ key: "order:live:txn_01abc", value: order });
    // A replay marker keeps its expiry, so a restore does not make it permanent.
    expect(byKey["evt:live:evt_01"]).toEqual({
      key: "evt:live:evt_01",
      value: "done",
      expiration: 1_800_000_000,
    });
    expect(byKey["ack:live:evt_02"].value).toBe("2026-12-01 replayed");
    // A JSON scalar stays the stored text, so "1" and 1 cannot both restore as one.
    expect(byKey["txnlic:live:txn_01abc:lic-1"].value).toBe("1");
    expect(parsed).toHaveLength(ledger.length);
    for (const p of parsed) {
      expect(Object.keys(p).sort()).toEqual(
        p.expiration === undefined ? ["key", "value"] : ["expiration", "key", "value"],
      );
    }
  });

  it("leaves out a key that vanished between the list and the read", async () => {
    const kv = makeLedgerKv(ledger);
    kv.vanish.add("evt:live:evt_01");
    const keys = (await exportLedger(kv as never)).map((l) => JSON.parse(l).key);
    expect(keys).not.toContain("evt:live:evt_01");
    expect(keys).toHaveLength(ledger.length - 1);
  });

  it("refuses to stop at an incomplete page with no cursor", async () => {
    const kv = makeLedgerKv(ledger);
    kv.list = async () => ({ keys: [{ name: "order:live:txn_01abc" }], list_complete: false });
    await expect(exportLedger(kv as never)).rejects.toThrow();
  });
});

describe("backup: the object key", () => {
  it("is the UTC date of the run, built from components", () => {
    expect(backupObjectKey(NOW)).toBe("ledger/2026-12-04.ndjson");
    expect(backupObjectKey(Date.UTC(2026, 0, 5, 23, 59, 59, 999))).toBe("ledger/2026-01-05.ndjson");
    expect(backupObjectKey(Date.UTC(2027, 0, 1, 0, 0, 0))).toBe("ledger/2027-01-01.ndjson");
  });

  it("reads back only real export keys", () => {
    expect(backupKeyDay("ledger/2026-12-04.ndjson")).toBe(Math.floor(NOW / DAY_MS));
    for (const k of [
      "ledger/2026-02-30.ndjson", // no such day
      "ledger/2026-12-04.ndjson.bak",
      "ledger/notes.txt",
      "other/2026-12-04.ndjson",
      "ledger/2026-1-4.ndjson",
    ]) {
      expect(backupKeyDay(k)).toBeNull();
    }
  });
});

describe("backup: retention", () => {
  it("deletes exports N or more days old, and nothing else", async () => {
    const strays = ["ledger/notes.txt", "ledger/2026-02-30.ndjson", "other/2020-01-01.ndjson"];
    const bucket = makeBucket([...Array.from({ length: 41 }, (_, d) => dayKey(d)), ...strays], 7);
    const pruned = await pruneBackups(bucket, NOW, 30);
    expect(pruned).toBe(11); // days 30..40
    for (let d = 0; d < 30; d++) expect(bucket.objects.has(dayKey(d))).toBe(true);
    for (let d = 30; d <= 40; d++) expect(bucket.objects.has(dayKey(d))).toBe(false);
    for (const s of strays) expect(bucket.objects.has(s)).toBe(true);
  });

  it("deletes in batches of at most 1,000 keys", async () => {
    const bucket = makeBucket(Array.from({ length: 1205 }, (_, d) => dayKey(d + 30)));
    expect(await pruneBackups(bucket, NOW, 30)).toBe(1205);
    expect(bucket.deleteCalls.map((c) => c.length)).toEqual([1000, 205]);
    expect(bucket.objects.size).toBe(0);
  });

  it("refuses to prune from a truncated list page with no cursor", async () => {
    const bucket = makeBucket([dayKey(40)]);
    bucket.list = async () => ({ objects: [{ key: dayKey(40) }], truncated: true });
    await expect(pruneBackups(bucket, NOW, 30)).rejects.toThrow();
    expect(bucket.deleteCalls).toHaveLength(0);
  });

  it("parses the retention var, and refuses rather than guesses", () => {
    expect(parseRetentionDays(undefined)).toBe(DEFAULT_BACKUP_RETENTION_DAYS);
    expect(parseRetentionDays("")).toBe(DEFAULT_BACKUP_RETENTION_DAYS);
    expect(parseRetentionDays("7")).toBe(7);
    expect(parseRetentionDays(" 30 ")).toBe(30);
    // Above 30 the var would outlive the bucket's lifecycle rule and /privacy.
    for (const bad of ["0", "-3", "1.5", "abc", "31", "366", "30d"]) {
      expect(parseRetentionDays(bad)).toBeNull();
    }
  });
});

describe("backup: a whole run", () => {
  it("writes today's export as NDJSON, then prunes", async () => {
    const bucket = makeBucket([dayKey(1), dayKey(29), dayKey(30), dayKey(45)]);
    const outcome = await runLedgerBackup(makeEnv({ LEDGER_BACKUP: bucket }) as never, NOW);
    expect(outcome).toMatchObject({
      status: "written",
      key: "ledger/2026-12-04.ndjson",
      records: ledger.length,
      pruned: 2,
    });
    expect(bucket.puts).toHaveLength(1);
    const { value, contentType } = bucket.puts[0];
    expect(contentType).toBe("application/x-ndjson");
    expect(value.endsWith("\n")).toBe(true);
    expect(value.trimEnd().split("\n")).toHaveLength(ledger.length);
    expect([...bucket.objects.keys()].sort()).toEqual([dayKey(0), dayKey(1), dayKey(29)].sort());
  });

  it("skips without a bucket binding: one log line, no alert, no KV reads", async () => {
    const kv = makeLedgerKv(ledger);
    const outcome = await scheduledLedgerBackup(
      makeEnv({ LEDGER_BACKUP: undefined, LEDGER_KV: kv }) as never,
      NOW,
    );
    expect(outcome).toEqual({ status: "skipped" });
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0])).toMatchObject({ result: "backup-skipped", stage: "backup" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(kv.listCalls).toHaveLength(0);
  });

  it("a failed export writes nothing, prunes nothing, and alerts without PII", async () => {
    const kv = makeLedgerKv(ledger);
    kv.failList = true;
    const bucket = makeBucket([dayKey(40)]);
    const outcome = await scheduledLedgerBackup(
      makeEnv({ LEDGER_KV: kv, LEDGER_BACKUP: bucket }) as never,
      NOW,
    );
    expect(outcome).toMatchObject({ status: "failed", cause: "export" });
    expect(bucket.puts).toHaveLength(0);
    expect(bucket.objects.has(dayKey(40))).toBe(true);
    const bodies = alertBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("stage=backup");
    expect(bodies[0]).toContain("cause=export");
    expect(bodies[0]).not.toContain(EMAIL);
    expect(logs.join("\n")).not.toContain(EMAIL);
  });

  it("a failed write keeps every old export and alerts", async () => {
    const bucket = makeBucket([dayKey(40)]);
    bucket.failPut = true;
    const outcome = await scheduledLedgerBackup(makeEnv({ LEDGER_BACKUP: bucket }) as never, NOW);
    expect(outcome).toMatchObject({ status: "failed", cause: "write" });
    expect(bucket.deleteCalls).toHaveLength(0);
    expect(bucket.objects.has(dayKey(40))).toBe(true);
    expect(alertBodies()[0]).toContain("cause=write");
    expect(alertBodies()[0]).not.toContain(EMAIL);
  });

  it("a bad retention var still writes the export but deletes nothing, and alerts", async () => {
    for (const bad of ["0", "thirty"]) {
      _resetAlertThrottleForTests();
      fetchMock.mockClear();
      const bucket = makeBucket([dayKey(40)]);
      const outcome = await scheduledLedgerBackup(
        makeEnv({ LEDGER_BACKUP: bucket, LEDGER_BACKUP_RETENTION_DAYS: bad }) as never,
        NOW,
      );
      expect(outcome).toMatchObject({ status: "failed", cause: "retention-config" });
      expect(bucket.objects.has(dayKey(0))).toBe(true);
      expect(bucket.objects.has(dayKey(40))).toBe(true);
      expect(alertBodies()[0]).toContain("cause=retention-config");
    }
  });

  it("a failed prune keeps today's export and alerts", async () => {
    const bucket = makeBucket([dayKey(40)]);
    bucket.list = async () => {
      throw new Error("R2 list failed");
    };
    const outcome = await scheduledLedgerBackup(makeEnv({ LEDGER_BACKUP: bucket }) as never, NOW);
    expect(outcome).toMatchObject({ status: "failed", cause: "prune" });
    expect(bucket.objects.has(dayKey(0))).toBe(true);
    expect(alertBodies()[0]).toContain("cause=prune");
  });

  it("resolves even when the alert itself throws", async () => {
    fetchMock.mockImplementation(async () => {
      throw new Error("webhook down");
    });
    const bucket = makeBucket();
    bucket.failPut = true;
    await expect(
      scheduledLedgerBackup(makeEnv({ LEDGER_BACKUP: bucket }) as never, NOW),
    ).resolves.toMatchObject({ status: "failed", cause: "write" });
  });

  it("logs counts and the object key only, never a value", async () => {
    const env = makeEnv();
    await scheduledLedgerBackup(env as never, NOW);
    expect(logs).toHaveLength(1);
    const line = JSON.parse(logs[0]);
    expect(line).toEqual({
      result: "backup-written",
      ts: Math.floor(NOW / 1000),
      stage: "backup",
      key: "ledger/2026-12-04.ndjson",
      records: ledger.length,
      // The size R2 reported for the stored object, not a recount.
      bytes: Buffer.byteLength(env.LEDGER_BACKUP.puts[0].value, "utf-8"),
      pruned: 0,
    });
    expect(logs[0]).not.toContain(EMAIL);
  });

  it("an alert whose send throws holds the key for one minute only (#2710)", async () => {
    // A throw while sending must not leave a five-minute slot behind: the
    // claim is a one-minute lease that only a delivered alert extends.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    try {
      let throws = true;
      const failedRun = async () => {
        const bucket = makeBucket([dayKey(40)]);
        bucket.failPut = true;
        const env = makeEnv({ LEDGER_BACKUP: bucket });
        Object.defineProperty(env, "ALERT_WEBHOOK_URL", {
          get() {
            if (throws) throw new Error("boom");
            return "https://hooks.example.com/ops";
          },
        });
        await scheduledLedgerBackup(env as never, Date.now());
      };
      await failedRun();
      expect(alertBodies()).toHaveLength(0);
      // The lost alert is not silent: a send that rejects outright is logged.
      expect(
        logs.some((l) => l.includes('"alert-undeliverable"') && l.includes('"cause":"threw"')),
      ).toBe(true);
      throws = false;
      vi.setSystemTime(NOW + 30_000);
      await failedRun();
      expect(alertBodies()).toHaveLength(0);
      vi.setSystemTime(NOW + 60_001);
      await failedRun();
      expect(alertBodies()).toHaveLength(1);
      expect(alertBodies()[0]).toContain("cause=write");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("backup: the dead-man check on the delivery-check cron", () => {
  it("is quiet when today's export exists", async () => {
    const bucket = makeBucket([dayKey(0)]);
    expect(await checkTodaysBackup(makeEnv({ LEDGER_BACKUP: bucket }) as never, NOW)).toBe(false);
    expect(bucket.heads).toEqual(["ledger/2026-12-04.ndjson"]);
    expect(alertBodies()).toHaveLength(0);
  });

  it("alerts cause=missing when today's export does not exist", async () => {
    const bucket = makeBucket([dayKey(1)]); // yesterday's is not today's
    expect(await checkTodaysBackup(makeEnv({ LEDGER_BACKUP: bucket }) as never, NOW)).toBe(true);
    const bodies = alertBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("stage=backup");
    expect(bodies[0]).toContain("cause=missing");
  });

  it("alerts cause=unverified when R2 cannot be asked", async () => {
    const bucket = makeBucket([dayKey(0)]);
    bucket.failHead = true;
    expect(await checkTodaysBackup(makeEnv({ LEDGER_BACKUP: bucket }) as never, NOW)).toBe(true);
    expect(alertBodies()[0]).toContain("cause=unverified");
  });

  it("skips without the binding: no log, no alert", async () => {
    expect(await checkTodaysBackup(makeEnv({ LEDGER_BACKUP: undefined }) as never, NOW)).toBe(
      false,
    );
    expect(logs).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("backup: cron dispatch keeps the delivery check apart", () => {
  it("the backup cron runs only the backup", async () => {
    const bucket = makeBucket();
    await issuanceWorker.scheduled(
      { cron: LEDGER_BACKUP_CRON },
      makeEnv({
        LEDGER_BACKUP: bucket,
      }) as never,
    );
    expect(bucket.puts).toHaveLength(1);
    // The delivery check's first act is a Paddle API call; none was made.
    expect(fetchMock.mock.calls.filter(([u]) => isPaddleApi(u))).toHaveLength(0);
  });

  it("the delivery-check cron, no cron and an unknown cron run the check, then the dead-man check, and never write", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    try {
      for (const controller of [{ cron: DELIVERY_CHECK_CRON }, {}, { cron: "5 4 * * *" }]) {
        fetchMock.mockClear();
        logs.length = 0;
        const bucket = makeBucket([dayKey(0)]);
        await issuanceWorker.scheduled(controller, makeEnv({ LEDGER_BACKUP: bucket }) as never);
        expect(bucket.puts).toHaveLength(0);
        expect(bucket.deleteCalls).toHaveLength(0);
        expect(bucket.heads).toEqual(["ledger/2026-12-04.ndjson"]);
        expect(fetchMock.mock.calls.filter(([u]) => isPaddleApi(u)).length).toBeGreaterThan(0);
        const unrecognised = logs
          .map((l) => JSON.parse(l))
          .filter((l) => l.result === "cron-unrecognised");
        expect(unrecognised).toEqual(
          controller.cron === "5 4 * * *"
            ? [{ result: "cron-unrecognised", ts: Math.floor(NOW / 1000), cron: "5 4 * * *" }]
            : [],
        );
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("the delivery-check cron alerts cause=missing when the 04:00 export never happened", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    try {
      const bucket = makeBucket([dayKey(1)]);
      await issuanceWorker.scheduled(
        { cron: DELIVERY_CHECK_CRON },
        makeEnv({ LEDGER_BACKUP: bucket }) as never,
      );
      expect(alertBodies().filter((b) => b.includes("cause=missing"))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a delivery alert and a missing-backup alert in one run both send, and the delivery alert is unchanged", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    try {
      // Baseline: the same failing delivery check with no bucket bound. The
      // fetch stub answers Paddle with `{}`, so the check alerts cannot-run.
      await issuanceWorker.scheduled(
        { cron: DELIVERY_CHECK_CRON },
        makeEnv({ LEDGER_BACKUP: undefined }) as never,
      );
      const baseline = alertBodies();
      expect(baseline).toHaveLength(1);
      expect(baseline[0]).toContain("stage=delivery-check");

      _resetAlertThrottleForTests();
      fetchMock.mockClear();
      await issuanceWorker.scheduled(
        { cron: DELIVERY_CHECK_CRON },
        makeEnv({ LEDGER_BACKUP: makeBucket([dayKey(1)]) }) as never,
      );
      const both = alertBodies();
      expect(both).toHaveLength(2);
      expect(both[0]).toBe(baseline[0]);
      expect(both[1]).toContain("stage=backup");
      expect(both[1]).toContain("cause=missing");
      // The alert names every cause, the 04:00 failure first (review round 2).
      for (const cause of [
        "earlier stage=backup alert",
        "deploy landed after 04:00",
        "cron-unrecognised",
        "killed",
      ]) {
        expect(both[1]).toContain(cause);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("wrangler.toml schedules the backup cron and binds a placeholder private bucket", () => {
    const toml = readFileSync(
      fileURLToPath(new URL("../../infra/license-issuance-worker/wrangler.toml", import.meta.url)),
      "utf-8",
    );
    const crons = /^crons\s*=\s*\[(.*)\]\s*$/m.exec(toml)?.[1] ?? "";
    expect(crons).toContain(`"${LEDGER_BACKUP_CRON}"`);
    expect(crons).toContain(`"${DELIVERY_CHECK_CRON}"`);
    expect(toml).toMatch(
      /\[\[r2_buckets\]\]\s*\nbinding = "LEDGER_BACKUP"\s*\nbucket_name = "replace-with-ledger-backup-bucket"/,
    );
    // Wrangler validates every bucket_name in the config it loads, so a
    // placeholder outside R2's naming rule (lowercase letters, digits and
    // hyphens, 3-63 chars, alphanumeric at both ends) breaks EVERY wrangler
    // command run in this folder, `versions view` for a redeploy included.
    for (const [, name] of toml.matchAll(/^bucket_name\s*=\s*"([^"]*)"/gm)) {
      expect(name).toMatch(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
    }
    // The sandbox must not inherit a production bucket.
    expect(toml).not.toMatch(/^\[\[env\.sandbox\.r2_buckets\]\]/m);
  });
});

describe("backup: the restore converter (scripts/ledger-restore.mjs)", () => {
  const exportText = async (entries: Entry[]) =>
    `${(await exportLedger(makeLedgerKv(entries) as never)).join("\n")}\n`;

  it("round-trips an export into kv bulk put pairs, value for value", async () => {
    const pairs = toBulkPut(await exportText(ledger), { nowS: 1_700_000_000 });
    expect(pairs.map((p) => p.key).sort()).toEqual(ledger.map((e) => e.name).sort());
    for (const e of ledger) {
      const p = pairs.find((x) => x.key === e.name);
      expect(p?.value).toBe(e.value);
      expect(p?.expiration).toBe(e.expiration);
    }
  });

  it("blanks the email of an erased order and keeps an erased ack as §7 step 2 leaves it", async () => {
    const withPiiAck: Entry[] = [
      ...ledger,
      { name: "ack:live:evt_03", value: `2026-11-20 manual-fulfil, mailed ${EMAIL}` },
      { name: "ack:live:evt_04", value: `sent by hand to ${EMAIL}` },
    ];
    const pairs = toBulkPut(await exportText(withPiiAck), {
      erased: ["order:live:txn_01abc", "ack:live:evt_02", "ack:live:evt_03", "ack:live:evt_04"],
      nowS: Date.UTC(2026, 11, 4) / 1000,
    });
    const val = (k: string) => pairs.find((p) => p.key === k)?.value;
    // The key stays, so the delivery check does not alert on that failure again.
    expect(val("ack:live:evt_02")).toBe("2026-12-01 replayed");
    expect(val("ack:live:evt_03")).toBe("2026-11-20 erased");
    expect(val("ack:live:evt_04")).toBe("2026-12-04 erased");
    const order = JSON.parse(val("order:live:txn_01abc") ?? "");
    expect(order).toEqual({ ...order, email: "", emailSent: true });
    expect(order.licenseId).toBe("lic-1");
    expect(JSON.stringify(pairs)).not.toContain(EMAIL);
  });

  it("drops a legacy name from an erased order only, keeping every other field (#2672)", async () => {
    const NAME = "Ada Buyer";
    const legacy = {
      orderId: "txn_01leg",
      licenseId: "lic-9",
      email: EMAIL,
      name: NAME,
      type: "personal",
      createdAt: "2026-10-01T00:00:00Z",
      updateWindowEnd: null,
      emailSent: false,
      refunded: true,
      version: "1.0",
      lines: 2,
    };
    const kept = { ...legacy, orderId: "txn_01kep", licenseId: "lic-8" };
    const keptValue = JSON.stringify(kept);
    const entries: Entry[] = [
      ...ledger,
      { name: "order:live:txn_01leg", value: JSON.stringify(legacy) },
      { name: "order:live:txn_01kep", value: keptValue },
    ];
    const pairs = toBulkPut(await exportText(entries), {
      erased: ["order:live:txn_01leg"],
      nowS: 1_700_000_000,
    });
    const val = (k: string) => pairs.find((p) => p.key === k)?.value;
    const erased = JSON.parse(val("order:live:txn_01leg") ?? "");
    expect(erased).not.toHaveProperty("name");
    expect(val("order:live:txn_01leg")).not.toContain(NAME);
    expect(erased.email).toBe("");
    expect(erased.emailSent).toBe(true);
    expect(erased.licenseId).toBe("lic-9");
    expect(erased.refunded).toBe(true);
    expect(erased.version).toBe("1.0");
    expect(erased.lines).toBe(2);
    // A record not in the erasure log goes back byte for byte, name and all.
    expect(val("order:live:txn_01kep")).toBe(keptValue);
  });

  it("warns, by key only, about an erased key the export does not hold, and still converts", async () => {
    const warnings: string[] = [];
    const pairs = toBulkPut(await exportText(ledger), {
      erased: ["order:live:txn_01abc", "order:live:txn_01abd", "ack:live:evt_99"],
      nowS: 1_700_000_000,
      warn: (m) => warnings.push(m),
    });
    expect(pairs).toHaveLength(ledger.length);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("order:live:txn_01abd");
    expect(warnings[1]).toContain("ack:live:evt_99");
    expect(warnings.join("\n")).not.toContain(EMAIL);
  });

  it("leaves out a key that has expired or expires within a minute", async () => {
    const pairs = toBulkPut(await exportText(ledger), { nowS: 1_800_000_000 - 30 });
    expect(pairs.some((p) => p.key === "evt:live:evt_01")).toBe(false);
  });

  it("refuses a log entry that is neither order: nor ack:, and a line that is not JSON, without echoing it", async () => {
    expect(() => toBulkPut("", { erased: ["txnlic:live:x"] })).toThrow(/order: or ack:/);
    let message = "";
    try {
      toBulkPut(`wrangler banner ${EMAIL}\n`);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/line 1 is not JSON/);
    expect(message).not.toContain(EMAIL);
  });

  it("works as a CLI: stdin in, a 0600 file out, nothing on stdout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ledger-restore-"));
    try {
      const out = join(dir, "bulk.json");
      const run = spawnSync(
        process.execPath,
        [RESTORE_SCRIPT, out, "order:live:txn_01abc", "order:live:txn_typo"],
        {
          input: await exportText(ledger),
          encoding: "utf-8",
        },
      );
      expect(run.status).toBe(0);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("erased key order:live:txn_typo is not in this export");
      expect(run.stderr).toContain(
        `${ledger.length} keys written from ${ledger.length} export lines (0 expired)`,
      );
      expect(run.stderr).not.toContain(EMAIL);
      const pairs = JSON.parse(readFileSync(out, "utf-8"));
      expect(pairs).toHaveLength(ledger.length);
      expect(JSON.stringify(pairs)).not.toContain(EMAIL);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
