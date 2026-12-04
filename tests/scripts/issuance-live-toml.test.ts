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
  { name: "ALERT_WEBHOOK_URL", type: "plain_text", text: "https://alerts.example/topic" },
  { name: "PADDLE_PRICE_IDS", type: "plain_text", text: "pri_test" },
  { name: "RESEND_FROM", type: "plain_text", text: 'Tandem "Store" <hello@example.com>' },
  { name: "SUPPORT_EMAIL", type: "plain_text", text: "support@example.com" },
  { name: "TANDEM_ISSUANCE_ENV", type: "plain_text", text: "production" },
  { name: "TANDEM_PRIVATE_KEY", type: "secret_text" },
];

const live = buildLiveToml(TRACKED, BINDINGS);
const code = live.split("\n").filter((l) => l.trim() !== "" && !l.trimStart().startsWith("#"));

describe("the live wrangler config rebuilt from Cloudflare's bindings", () => {
  it("carries every live plain-text var under [vars], and only those", () => {
    const start = code.indexOf("[vars]");
    const next = code.findIndex((l, i) => i > start && l.startsWith("["));
    expect(code.slice(start + 1, next)).toEqual([
      'ALERT_WEBHOOK_URL = "https://alerts.example/topic"',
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
  });

  it("refuses when a KV namespace has no single placeholder to fill", () => {
    expect(() =>
      buildLiveToml(TRACKED, [
        ...BINDINGS,
        { name: "EXTRA_KV", type: "kv_namespace", namespace_id: "x" },
      ]),
    ).toThrow(/EXTRA_KV/);
  });
});
