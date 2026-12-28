/**
 * The long sample 6b edits far pages on (plan 4.4): `MAX_EDIT_PAGES` pages,
 * every repeat of the fidelity body counted by the raw record scan the
 * fidelity check uses, independently of the pairing code.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  FIDELITY_PMD,
  LONG_PAGES,
  LONG_REPEATS,
  longSample,
  readLongSample,
} from "../../../scripts/pmd-fidelity/long-sample.js";
import { rawCounts } from "../../../scripts/pmd-fidelity/prepare.js";
import { MAX_EDIT_PAGES } from "../../../src/client/editor/pmd-page-edit/apply-layout.js";
import {
  PmdLayout,
  prepareForLayout,
  wasm,
} from "../../../src/server/file-io/pmd/layout-engine.js";

const GOLDEN = JSON.parse(readFileSync("tests/fixtures/pmd-fidelity/fidelity-golden.json", "utf8"))
  .fidelity as { runs: number; words: number };

async function record(text: string): Promise<string> {
  const module = await wasm.compile(readFileSync("vendor/pmd-web/pmd.wasm"));
  const prepared = prepareForLayout(text);
  if (!prepared.ok) throw new Error("not laid out");
  return new PmdLayout(module, prepared.text).record();
}

const pagesOf = (rec: string) => rec.split("\n").filter((l) => l.startsWith("page ")).length;

describe("the long sample", () => {
  it("is MAX_EDIT_PAGES pages, the least repeats that lay out to it", async () => {
    expect(LONG_PAGES).toBe(MAX_EDIT_PAGES);
    const rec = await record(readLongSample());
    expect(pagesOf(rec)).toBe(LONG_PAGES);
    const fewer = await record(longSample(readFileSync(FIDELITY_PMD, "utf8"), LONG_REPEATS - 1));
    expect(pagesOf(fewer)).toBeLessThan(LONG_PAGES);
  }, 60_000);

  it("holds the fidelity sample's golden words once per repeat", async () => {
    const rec = await record(readLongSample());
    expect(rawCounts(rec)).toEqual({
      runs: GOLDEN.runs * LONG_REPEATS,
      // Each repeat's first heading gains two words: "part" and its number.
      words: (GOLDEN.words + 2) * LONG_REPEATS,
    });
  }, 60_000);

  it("numbers every repeat's first heading and its ids (the other blocks repeat as copies)", () => {
    const text = readLongSample();
    for (const i of [1, 70, LONG_REPEATS]) {
      expect(text).toContain(`# Fidelity sample, part ${i} {#top-${i}}`);
      expect(text).toContain(`{#headings-${i}}`);
    }
    expect(text.match(/\{#top-\d+\}/g)?.length).toBe(LONG_REPEATS);
  });
});
