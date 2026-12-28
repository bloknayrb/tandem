import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readAppSource, stripAppComments } from "../helpers/app-source";

/**
 * App's derivation of the title bar's chip (#1123, ADR-039 Label decision L2),
 * pinned from source because no test drives the chip through a mounted App. The decision itself
 * is `resolveDefaultModelChip` (model-chip.test.ts); these pins hold that App
 * feeds it the chat setting the status pill reads, the licence's AI-off state
 * from `aiReadiness`. The chat setting itself is derived in
 * `hooks/useChatAnswererView.svelte.ts` (tech-debt step D3.7). The first-run window's mount is pinned in
 * model-first-run.test.ts, not here.
 */

const app = readAppSource();
const view = stripAppComments(
  readFileSync(join(process.cwd(), "src/client/hooks/useChatAnswererView.svelte.ts"), "utf-8"),
);
const count = (re: RegExp, source = app) => source.match(new RegExp(re.source, "g"))?.length ?? 0;

describe("App's title-bar chip wiring (#1123 L2)", () => {
  it("derives the label once, from the chat setting and the loaded list", () => {
    expect(count(/resolveDefaultModelChip\(/)).toBe(1);
    expect(
      count(
        /const defaultModelLabel = \$derived\(\s*resolveDefaultModelChip\(\{\s*defaultModelId: modelsStore\.defaultModelId,\s*models: modelsStore\.models,\s*loaded: modelsStore\.loaded,\s*chatSetting: chatAnswererView\.localChatSetting,\s*aiOff: aiReadiness\.aiNotice !== null,?\s*\}\),?\s*\);/,
      ),
    ).toBe(1);
  });

  it("passes the title bar the resolved label", () => {
    expect(count(/const modelChip = \$derived\(defaultModelLabel\)/)).toBe(1);
    expect(count(/defaultModelLabel=\{modelChip\}/)).toBe(2);
  });

  it("the chat setting is the pill's", () => {
    expect(
      count(
        /const localChatSetting = \$derived\(\s*localChatSettingFor\(chatAnswerer, deps\.aiReadiness\.launcherHeldForLocalModel\),?\s*\);/,
        view,
      ),
    ).toBe(1);
    // The pill and the chip read the same getter.
    expect(count(/get localChatSetting\(\) \{\s*return localChatSetting;\s*\}/, view)).toBe(1);
    expect(count(/aiLocalChat=\{chatAnswererView\.localChatSetting\}/)).toBe(1);
  });
});
