import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RUN_PAGES_PER_ASK } from "../../../src/client/editor/pmd-page-edit/apply-layout";

describe("applyPageLayout's runs requests", () => {
  it("ask no more pages at once than the route accepts", () => {
    const route = readFileSync("src/server/mcp/routes/pmd-runs.ts", "utf8");
    const most = route.match(/export const MAX_RUN_PAGES = (\d+);/);
    expect(most).not.toBeNull();
    expect(RUN_PAGES_PER_ASK).toBe(Number(most?.[1]));
  });
});
