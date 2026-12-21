import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACP_ENABLED } from "../../src/shared/acp/contract.js";

/**
 * OpenCode ACP ships dark behind compile-time `ACP_ENABLED = false` (ADR-060).
 *
 * Mirrors `e2e-docx-skip-wiring.test.ts`: pins the exact set of E2E specs
 * skipped on `!ACP_ENABLED` so no unrelated spec can quietly hide behind the
 * flag, and fails loudly when `ACP_ENABLED` flips to `true` so the spec is
 * un-skipped and this guard is retired.
 */
const EXPECTED_SKIPS: Record<string, string[]> = {
  "acp-opencode.spec.ts": ["file"],
};

const E2E_DIR = join(import.meta.dirname, "..", "e2e");
const BACKSLASH = String.fromCharCode(92);
const SKIP = /^([ \t]*)test\.(?:skip|fixme)\(\s*!\s*ACP_ENABLED\b/gm;

function skipCounts(): Record<string, string[]> {
  const counts: Record<string, string[]> = {};
  for (const entry of readdirSync(E2E_DIR, { recursive: true, encoding: "utf-8" })) {
    if (!entry.endsWith(".spec.ts")) continue;
    const text = readFileSync(join(E2E_DIR, entry), "utf-8");
    const scopes = [...text.matchAll(SKIP)].map((m) => (m[1] === "" ? "file" : "test"));
    if (scopes.length > 0) counts[entry.replaceAll(BACKSLASH, "/")] = scopes;
  }
  return counts;
}

describe("E2E ACP skips while OpenCode ACP ships dark (ADR-060)", () => {
  it("the skipped set is exactly the pinned list", () => {
    const counts = skipCounts();
    expect(Object.keys(counts).length).toBeGreaterThan(0);
    expect(counts).toEqual(EXPECTED_SKIPS);
  });

  it("is still needed: ACP_ENABLED is false in this build", () => {
    expect(ACP_ENABLED).toBe(false);
  });
});
