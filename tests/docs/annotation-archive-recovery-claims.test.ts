import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { anchorIndex, hasAnchor } from "../../scripts/check-doc-links.mjs";
import { ANNOTATION_RECOVERY_DOC_URL } from "../../src/cli/doctor-annotation-store.js";

/**
 * `tandem doctor` points every set-aside annotation warn at one section of
 * `docs/troubleshooting.md` by absolute URL (desktop users have no local
 * docs), which the relative-link checker cannot see. This pins that the anchor
 * resolves and that the section still carries the hazards the #1980 reviews
 * made load-bearing. It pins presence, not truth: if the park or quarantine
 * mechanism in `src/server/annotations/store.ts` changes, re-read the section.
 */

const repoRoot = path.resolve(__dirname, "../..");
const DOC = "docs/troubleshooting.md";
const REPO_BLOB = "https://github.com/bloknayrb/tandem/blob/master/";

function section(markdown: string, heading: string): string {
  const start = markdown.indexOf(`\n${heading}\n`);
  expect(start, `missing heading ${heading}`).toBeGreaterThan(-1);
  const end = markdown.indexOf("\n## ", start + 1);
  return markdown.slice(start, end === -1 ? undefined : end);
}

describe("annotation archive recovery doc (#1980)", () => {
  const markdown = readFileSync(path.join(repoRoot, DOC), "utf-8");
  const body = section(markdown, "## Recovering annotations Tandem set aside");

  it("doctor's URL names this file and a heading that exists", () => {
    expect(ANNOTATION_RECOVERY_DOC_URL.startsWith(`${REPO_BLOB}${DOC}#`)).toBe(true);
    const anchor = ANNOTATION_RECOVERY_DOC_URL.split("#")[1];
    expect(hasAnchor(anchorIndex(markdown), anchor)).toBe(true);
  });

  it("names all four shapes and says they are never deleted", () => {
    for (const shape of [".corrupt.<ts>", ".future`", ".future.<ts>-<hex>", ".partial.<hex>"]) {
      expect(body).toContain(shape);
    }
    expect(body).toMatch(/never deleted/);
    // Not to be conflated with the session quarantine, which IS reaped.
    expect(body).toContain("removed after 30 days");
  });

  it("carries the hazards the reviews made blocking", () => {
    expect(body).toMatch(/Never rename or copy a set-aside file over a live/);
    expect(body).toMatch(/On an older Tandem the same thing happens again/);
    expect(body).toMatch(/Tombstones are dropped after 30 days/);
    expect(body).toMatch(/Merge only rows you recognise as missing/);
    expect(body).toMatch(/do not merge into a live file written by an older Tandem/);
    expect(body).toMatch(/outside\*\* `annotations\/`/);
    expect(body).toContain("JSON.parse");
    expect(body).toMatch(/modified time/);
    expect(body).toMatch(/Quit Tandem entirely/);
    expect(body).toContain("Annotation store lock: not held");
    expect(body).toMatch(/never change `type`, `audience` or `author`/);
    expect(body).toMatch(/Remove any `answers`, `replyTo` and `settles`/);
    expect(body).toMatch(/do not ask an AI assistant/);
  });
});
