/**
 * The long sample for 6b's far-page tests (plan 4.4): the fidelity sample's
 * body repeated, each repeat numbered in its first heading's text and both
 * heading ids so the repeats can be told apart. Every other block is the
 * same in all repeats and shares one digest, so far-page pairing runs on
 * many copies of a digest (by `copy`/`copies`). Its meta, style and fonts
 * are the fidelity sample's, once.
 *
 * Built when a test needs it (about 500 KB, so not committed);
 * `tests/client/pmd-page-edit/long-sample.test.ts` holds its page count to `LONG_PAGES`
 * and its word count to the fidelity sample's golden count per repeat.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const FIDELITY_PMD = path.join(ROOT, "tests/fixtures/pmd-fidelity/fidelity.pmd");

/** How many times the body is repeated: the least that lays out to `LONG_PAGES`. */
export const LONG_REPEATS = 119;
/** The long sample's page count: `MAX_EDIT_PAGES`, the most 6b proves. */
export const LONG_PAGES = 75;

/** The long sample built from the fidelity sample's text `src`. */
export function longSample(src: string, repeats = LONG_REPEATS): string {
  const lines = src.split("\n");
  const start = lines.indexOf("%PMD:body");
  const end = lines.findIndex((l, i) => i > start && l.startsWith("%PMD:"));
  if (start < 0 || end < 0) throw new Error("no body section");
  const body = lines.slice(start + 1, end).join("\n");
  if (!body.includes("# Fidelity sample {#top}") || !body.includes("{#headings}"))
    throw new Error("the fidelity body changed: update longSample");
  const parts: string[] = [];
  for (let i = 1; i <= repeats; i++)
    parts.push(
      body
        .replace("# Fidelity sample {#top}", `# Fidelity sample, part ${i} {#top-${i}}`)
        .replace("{#headings}", `{#headings-${i}}`)
        .replace(/\n+$/, ""),
    );
  return [...lines.slice(0, start + 1), parts.join("\n\n"), "", ...lines.slice(end)].join("\n");
}

/** The long sample, from the fidelity sample on disk. */
export function readLongSample(): string {
  return longSample(readFileSync(FIDELITY_PMD, "utf8"));
}
