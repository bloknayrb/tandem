import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { closure, IMPORTS, sidecarEntries } from "../helpers/import-graph.js";

const ROOT = join(import.meta.dirname, "..", "..");

/**
 * ACP compile-time flag seam (ADR-060).
 *
 * `src/server/acp/acp-flag.ts` reads the tsup compile-time global
 * `__ACP_ENABLED__`, which is defined ONLY in the `server` and `cli` tsup
 * bundles. Define-less sidecar bundles (`stdio-bridge`, `channel`, `monitor`)
 * and `src/shared/` must NEVER reach `src/server/acp/acp-flag.ts` by any
 * import chain.
 */
describe("ACP flag module seam (ADR-060)", () => {
  const ACP_FLAG = "src/server/acp/acp-flag.ts";

  it("define-less sidecar bundles never reach acp-flag.ts", () => {
    const tsupSrc = readFileSync(join(ROOT, "tsup.config.ts"), "utf-8");
    const entries = sidecarEntries(tsupSrc);
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      const reachable = closure(entry);
      expect(
        reachable.has(ACP_FLAG),
        `${entry} reaches ${ACP_FLAG} — define-less bundles must never import __ACP_ENABLED__`,
      ).toBe(false);
    }
  });

  it("src/shared never imports acp-flag.ts", () => {
    const offending: string[] = [];
    for (const [file, targets] of IMPORTS) {
      if (file.startsWith("src/shared/") && targets.includes(ACP_FLAG)) {
        offending.push(file);
      }
    }
    expect(offending).toEqual([]);
  });
});
