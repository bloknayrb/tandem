import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildLiveToml } from "../../infra/license-issuance-worker/scripts/live-toml.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TRACKED = readFileSync(
  path.join(ROOT, "infra/license-issuance-worker/wrangler.toml"),
  "utf8",
);

// Shaped like `wrangler versions view --json`'s resources.bindings. Values are
// made up; the live ones are private.
const BINDINGS = [
  { name: "LEDGER_KV", type: "kv_namespace", namespace_id: "ledger0000" },
  { name: "LICENSE_KV", type: "kv_namespace", namespace_id: "license0000" },
  // A secret on the live Worker since 2026-12-10: the URL carries an ntfy token.
  { name: "ALERT_WEBHOOK_URL", type: "secret_text" },
  { name: "PADDLE_NOTIFICATION_SETTING_ID", type: "plain_text", text: "ntfset_test" },
  { name: "PADDLE_PRICE_IDS", type: "plain_text", text: "pri_test" },
  { name: "RESEND_FROM", type: "plain_text", text: 'Tandem "Store" <hello@example.com>' },
  { name: "SUPPORT_EMAIL", type: "plain_text", text: "support@example.com" },
  { name: "TANDEM_ISSUANCE_ENV", type: "plain_text", text: "production" },
  { name: "TANDEM_PRIVATE_KEY", type: "secret_text" },
  { name: "LEDGER_BACKUP", type: "r2_bucket", bucket_name: "ledger-backup-test" },
];
const BEFORE_BACKUP = BINDINGS.filter((b) => b.name !== "LEDGER_BACKUP");

const live = buildLiveToml(TRACKED, BINDINGS);
const code = live.split("\n").filter((l) => l.trim() !== "" && !l.trimStart().startsWith("#"));

describe("the live wrangler config rebuilt from Cloudflare's bindings", () => {
  it("carries every live plain-text var under [vars], and only those", () => {
    const start = code.indexOf("[vars]");
    const next = code.findIndex((l, i) => i > start && l.startsWith("["));
    expect(code.slice(start + 1, next)).toEqual([
      'PADDLE_NOTIFICATION_SETTING_ID = "ntfset_test"',
      'PADDLE_PRICE_IDS = "pri_test"',
      'RESEND_FROM = "Tandem \\"Store\\" <hello@example.com>"',
      'SUPPORT_EMAIL = "support@example.com"',
      'TANDEM_ISSUANCE_ENV = "production"',
    ]);
  });

  it("puts each live KV id under its own binding", () => {
    for (const [binding, id] of [
      ["LICENSE_KV", "license0000"],
      ["LEDGER_KV", "ledger0000"],
    ]) {
      const at = code.indexOf(`binding = "${binding}"`);
      expect(at).toBeGreaterThan(-1);
      expect(code[at + 1]).toBe(`id = "${id}"`);
    }
  });

  it("keeps the cron and observability, drops the sandbox env, leaves no placeholder", () => {
    expect(code).toContain("[triggers]");
    expect(code.some((l) => l.startsWith("crons ="))).toBe(true);
    expect(code).toContain("[observability]");
    expect(code.some((l) => l.includes("[env.sandbox"))).toBe(false);
    expect(code.some((l) => l.includes("REPLACE_WITH"))).toBe(false);
  });

  it("never writes a secret", () => {
    expect(code.some((l) => l.startsWith("TANDEM_PRIVATE_KEY"))).toBe(false);
    // The alert URL holds the ntfy token (#2710): a secret, never a [vars] line.
    expect(live.split("\n").some((l) => l.trimStart().startsWith("ALERT_WEBHOOK_URL"))).toBe(false);
  });

  it("refuses a live ALERT_WEBHOOK_URL that is a plain var (it holds a token)", () => {
    expect(() =>
      buildLiveToml(TRACKED, [
        ...BINDINGS.filter((b) => b.name !== "ALERT_WEBHOOK_URL"),
        {
          name: "ALERT_WEBHOOK_URL",
          type: "plain_text",
          text: "https://ntfy.sh/example-topic?auth=x",
        },
      ]),
    ).toThrow(/ALERT_WEBHOOK_URL is a plain var/);
  });

  it("refuses a live KV binding the tracked file does not declare", () => {
    expect(() =>
      buildLiveToml(TRACKED, [
        ...BINDINGS,
        { name: "EXTRA_KV", type: "kv_namespace", namespace_id: "x" },
      ]),
    ).toThrow(/EXTRA_KV/);
  });

  it("refuses a tracked KV binding the live Worker lacks", () => {
    expect(() =>
      buildLiveToml(
        TRACKED,
        BINDINGS.filter((b) => b.name !== "LEDGER_KV"),
      ),
    ).toThrow(/LEDGER_KV/);
  });

  it("refuses a live binding type it cannot carry", () => {
    expect(() => buildLiveToml(TRACKED, [...BINDINGS, { name: "LIMITS", type: "json" }])).toThrow(
      /LIMITS/,
    );
  });

  it("refuses a value TOML cannot hold", () => {
    const del = String.fromCharCode(0x7f);
    expect(() =>
      buildLiveToml(TRACKED, [...BINDINGS, { name: "BAD", type: "plain_text", text: `a${del}b` }]),
    ).toThrow(/BAD/);
  });

  it("refuses the sandbox Worker's bindings", () => {
    const sandbox = BINDINGS.map((b) =>
      b.name === "TANDEM_ISSUANCE_ENV" ? { ...b, text: "sandbox" } : b,
    );
    expect(() => buildLiveToml(TRACKED, sandbox)).toThrow(/not production/);
    expect(() =>
      buildLiveToml(TRACKED, [
        ...BINDINGS,
        { name: "SANDBOX_BUYER_EMAILS", type: "plain_text", text: "x" },
      ]),
    ).toThrow(/SANDBOX_BUYER_EMAILS/);
  });

  it("refuses when a var the repo declares is not on the live Worker", () => {
    expect(() =>
      buildLiveToml(
        TRACKED,
        BINDINGS.filter((b) => b.name !== "PADDLE_PRICE_IDS"),
      ),
    ).toThrow(/PADDLE_PRICE_IDS/);
  });

  it("names, without values, a live var still holding a placeholder", () => {
    const stale = BINDINGS.map((b) =>
      b.name === "PADDLE_PRICE_IDS" ? { ...b, text: "REPLACE_WITH_PADDLE_PRICE_IDS" } : b,
    );
    expect(() => buildLiveToml(TRACKED, stale)).toThrow(/in: PADDLE_PRICE_IDS$/);
  });

  it("refuses a value holding a lone surrogate", () => {
    const lone = String.fromCharCode(0xd800);
    expect(() =>
      buildLiveToml(TRACKED, [...BINDINGS, { name: "BAD", type: "plain_text", text: `a${lone}` }]),
    ).toThrow(/BAD/);
  });

  it("refuses a var name that is not a bare TOML key", () => {
    expect(() =>
      buildLiveToml(TRACKED, [...BINDINGS, { name: "A.B", type: "plain_text", text: "x" }]),
    ).toThrow(/A\.B/);
  });

  it("refuses a tracked file whose vars are not a [vars] table", () => {
    const dotted = TRACKED.replace("[vars]", "# vars moved");
    expect(() => buildLiveToml(dotted, BINDINGS)).toThrow(/\[vars\]/);
  });

  it("refuses vars written as dotted keys instead of a [vars] table", () => {
    const dotted = TRACKED.replace("[vars]", "").replace(
      'TANDEM_ISSUANCE_ENV = "production"',
      'vars.TANDEM_ISSUANCE_ENV = "production"',
    );
    expect(() => buildLiveToml(dotted, BINDINGS)).toThrow(/found 0/);
  });

  it("matches the KV block's binding and id keys exactly, not by prefix", () => {
    const decoy = TRACKED.replace(
      'binding = "LEDGER_KV"',
      'binding_note = "decoy"\nidentifier = "keep me"\nbinding = "LEDGER_KV"',
    );
    const lines = buildLiveToml(decoy, BINDINGS).split("\n");
    expect(lines).toContain('identifier = "keep me"');
    expect(lines).toContain('id = "ledger0000"');
  });

  it("keeps a production table placed after the sandbox env", () => {
    const appended = `${TRACKED}\n[[r2_buckets]]\nbinding = "ARCHIVE"\nbucket_name = "REPLACE_WITH_ARCHIVE"\n`;
    // ARCHIVE comes first in the bindings but second in the file, so a fill
    // by position rather than by binding name puts the buckets the wrong way.
    const lines = buildLiveToml(appended, [
      { name: "ARCHIVE", type: "r2_bucket", bucket_name: "tandem-archive" },
      ...BINDINGS,
    ]).split("\n");
    expect(lines[lines.indexOf('binding = "ARCHIVE"') + 1]).toBe('bucket_name = "tandem-archive"');
    expect(lines[lines.indexOf('binding = "LEDGER_BACKUP"') + 1]).toBe(
      'bucket_name = "ledger-backup-test"',
    );
  });

  it("refuses an R2 binding carrying a jurisdiction, which it would drop", () => {
    const eu = BINDINGS.map((b) => (b.name === "LEDGER_BACKUP" ? { ...b, jurisdiction: "eu" } : b));
    expect(() => buildLiveToml(TRACKED, eu)).toThrow(/LEDGER_BACKUP.*jurisdiction/);
  });

  it("refuses --r2 for a binding the tracked file does not declare", () => {
    expect(() => buildLiveToml(TRACKED, BINDINGS, { OTHER_R2: "other-bucket" })).toThrow(
      /OTHER_R2/,
    );
  });

  it("refuses a tracked R2 block with no bucket_name line", () => {
    const bare = TRACKED.replace('bucket_name = "replace-with-ledger-backup-bucket"', "");
    expect(() => buildLiveToml(bare, BINDINGS)).toThrow(/no bucket_name/);
  });

  it("puts the live bucket under its R2 binding", () => {
    const at = code.indexOf('binding = "LEDGER_BACKUP"');
    expect(at).toBeGreaterThan(-1);
    expect(code[at + 1]).toBe('bucket_name = "ledger-backup-test"');
  });

  it("refuses a tracked R2 binding the live Worker lacks, naming the --r2 flag", () => {
    expect(() => buildLiveToml(TRACKED, BEFORE_BACKUP)).toThrow(
      /LEDGER_BACKUP.*--r2 LEDGER_BACKUP=/,
    );
  });

  it("takes a first deploy's bucket from --r2", () => {
    const lines = buildLiveToml(TRACKED, BEFORE_BACKUP, { LEDGER_BACKUP: "new-bucket" }).split(
      "\n",
    );
    expect(lines[lines.indexOf('binding = "LEDGER_BACKUP"') + 1]).toBe(
      'bucket_name = "new-bucket"',
    );
  });

  it("refuses --r2 naming another bucket than the live one, or not a bucket name", () => {
    expect(() => buildLiveToml(TRACKED, BINDINGS, { LEDGER_BACKUP: "other-bucket" })).toThrow(
      /already binds/,
    );
    expect(() => buildLiveToml(TRACKED, BEFORE_BACKUP, { LEDGER_BACKUP: "Bad_Name" })).toThrow(
      /not an R2 bucket name/,
    );
  });

  it("refuses a live R2 binding the tracked file does not declare", () => {
    expect(() =>
      buildLiveToml(TRACKED, [
        ...BINDINGS,
        { name: "EXTRA_R2", type: "r2_bucket", bucket_name: "extra" },
      ]),
    ).toThrow(/EXTRA_R2/);
  });

  it("as a command, takes --r2 for a first deploy and refuses a bad flag", () => {
    const script = path.join(ROOT, "infra/license-issuance-worker/scripts/live-toml.mjs");
    const input = JSON.stringify({ resources: { bindings: BEFORE_BACKUP } });
    const ok = spawnSync(process.execPath, [script, "--r2", "LEDGER_BACKUP=new-bucket"], {
      input,
      encoding: "utf8",
    });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('bucket_name = "new-bucket"');
    const missing = spawnSync(process.execPath, [script], { input, encoding: "utf8" });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/--r2 LEDGER_BACKUP=/);
    const bad = spawnSync(process.execPath, [script, "--r2"], { input, encoding: "utf8" });
    expect(bad.status).toBe(1);
    const twice = spawnSync(
      process.execPath,
      [script, "--r2", "LEDGER_BACKUP=bucket-a", "--r2", "LEDGER_BACKUP=bucket-b"],
      { input, encoding: "utf8" },
    );
    expect(twice.status).toBe(1);
    expect(twice.stderr).toMatch(/given twice/);
  });

  it("fills each KV id by its binding line, even if the placeholders are swapped", () => {
    const swapped = TRACKED.replace("REPLACE_WITH_LICENSE_KV_NAMESPACE_ID", "SWAP_A")
      .replace("REPLACE_WITH_LEDGER_KV_NAMESPACE_ID", "REPLACE_WITH_LICENSE_KV_NAMESPACE_ID")
      .replace("SWAP_A", "REPLACE_WITH_LEDGER_KV_NAMESPACE_ID");
    const lines = buildLiveToml(swapped, BINDINGS).split("\n");
    expect(lines[lines.indexOf('binding = "LICENSE_KV"') + 1]).toBe('id = "license0000"');
    expect(lines[lines.indexOf('binding = "LEDGER_KV"') + 1]).toBe('id = "ledger0000"');
  });

  it("as a command, writes the config to stdout and only binding names to stderr", () => {
    const run = spawnSync(
      process.execPath,
      [path.join(ROOT, "infra/license-issuance-worker/scripts/live-toml.mjs")],
      { input: JSON.stringify({ resources: { bindings: BINDINGS } }), encoding: "utf8" },
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(live);
    expect(run.stderr).toContain("LEDGER_KV");
    for (const b of BINDINGS) {
      for (const v of [b.text, b.namespace_id]) if (v) expect(run.stderr).not.toContain(v);
    }
  });

  it("as a command, refuses non-JSON input without echoing it", () => {
    const run = spawnSync(
      process.execPath,
      [path.join(ROOT, "infra/license-issuance-worker/scripts/live-toml.mjs")],
      { input: "secret-ish banner text", encoding: "utf8" },
    );
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).not.toContain("secret-ish");
  });
});
