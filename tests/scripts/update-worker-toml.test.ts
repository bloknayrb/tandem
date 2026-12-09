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
    expect(section("observability.logs")).toContain("invocation_logs = false");
  });

  it("leaves traces off", () => {
    expect(section("observability.traces")).not.toContain("enabled = true");
  });
});
