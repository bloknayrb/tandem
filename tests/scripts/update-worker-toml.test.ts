import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const code = readFileSync(path.join(ROOT, "infra/license-update-worker/wrangler.toml"), "utf8")
  .split("\n")
  .map((l) => l.trim())
  .filter((l) => l !== "" && !l.startsWith("#"));

function section(name: string): string[] {
  const start = code.indexOf(`[${name}]`);
  if (start === -1) return [];
  const next = code.findIndex((l, i) => i > start && l.startsWith("["));
  return code.slice(start + 1, next === -1 ? undefined : next);
}

// Cloudflare's invocation record stores every request header, so with
// invocation logs on, each update check would retain the caller's
// X-Tandem-License-Id next to their IP (read on the live Worker, 2026-12-09).
describe("the update Worker's log retention", () => {
  it("keeps the Worker's own lines", () => {
    expect(section("observability")).toContain("enabled = true");
  });

  it("never retains Cloudflare's per-request invocation record", () => {
    expect(section("observability.logs")).toEqual(["enabled = true", "invocation_logs = false"]);
  });

  it("leaves traces off", () => {
    expect(section("observability.traces")).toEqual(["enabled = false"]);
    expect(code.some((l) => /traces/.test(l) && !l.startsWith("["))).toBe(false);
  });
});

// The tracked file is the production deploy config, so a plain `wrangler
// deploy` must reproduce production: a placeholder here would serve every
// licensed install "up to date" forever.
describe("the update Worker's tracked config is production's", () => {
  it("holds no placeholder", () => {
    expect(code.filter((l) => l.includes("REPLACE"))).toEqual([]);
  });

  it("serves only the custom domain the desktop app is to be built against", () => {
    expect(section("[routes]")).toEqual(['pattern = "updates.tandem.ink"', "custom_domain = true"]);
    expect(code).toContain("workers_dev = false");
    expect(code).toContain("preview_urls = false");
  });

  it("binds production's LICENSE_KV and manifest", () => {
    expect(section("[kv_namespaces]")).toEqual([
      'binding = "LICENSE_KV"',
      'id = "0c83e42a05974f78909e41d0ec397f16"',
    ]);
    expect(section("vars")).toContain(
      'PUBLIC_LATEST_JSON_URL = "https://github.com/bloknayrb/tandem/releases/latest/download/latest.json"',
    );
  });

  it("has no per-environment block that could override any of this", () => {
    expect(code.filter((l) => /^\[+\s*env\b/.test(l))).toEqual([]);
  });

  it("never carries the alert webhook, which is a secret", () => {
    expect(code.filter((l) => l.replace(/^["']/, "").startsWith("ALERT_WEBHOOK_URL"))).toEqual([]);
  });
});
