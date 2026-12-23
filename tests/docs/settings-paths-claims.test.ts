import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SETTINGS_SECTIONS } from "../../src/client/settings/destinations";

/**
 * Directions to a setting, held to the Settings dialog that exists.
 *
 * "Settings → Network" outlives the page it names in guides, notices and Rust
 * dialogs, and nothing else notices. So wherever a reader is sent to Settings,
 * the page has to be one of the twelve, and the thing after it has to be text
 * the client really shows. Comments are not read: they send nobody anywhere.
 */

const PAGES = [
  "General",
  "Appearance",
  "Editor",
  "Panels & annotations",
  "Accessibility",
  "Notifications",
  "Shortcuts",
  "AI Assistant",
  "Models & chat",
  "Server",
  "License",
  "Help & about",
];

/** Records of what was true when they were written. They keep the old names. */
const HISTORICAL = [
  "CHANGELOG.md",
  "docs/design-notes/",
  "docs/design-history/",
  "docs/design-system/",
  "docs/design-system-impl/conflicts-resolved.md",
  "docs/design-system-impl/derived-spec.md",
  "docs/reviews/",
  "docs/archive/",
  "docs/spikes/",
  "docs/superpowers/",
  "docs/plans/",
  "docs/roadmap-history.md",
  "docs/decisions.md",
  "docs/lessons-learned.md",
  "docs/perf-gate-results.md",
  "docs/v10-triage.md",
];

/** Other programs' settings, named by their own docs. */
const NOT_OURS = [
  "Settings** → **Secrets and variables",
  "Settings → Apps",
  "Settings → Trigger events",
  // The dark Cowork setup's own row, which no shipped page shows (ADR-055).
  "Settings → Cowork",
];

/** Labels the reorganization retired. */
const RETIRED =
  /Selection Sensitivity|Show floating selection toolbar|Show degraded banner after|Loopback Port|when my computer starts|Managed CLI agent|No AI connected yet|Margin annotation view|Scroll pill|Hide margins while the side panel|\b(?:Models|Network|About|Collaboration) tab\b/g;

const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8", maxBuffer: 1 << 26 })
  .split("\n")
  .filter(Boolean);

const isDoc = (f: string) =>
  (f.endsWith(".md") && !f.startsWith("tests/")) || f.startsWith(".github/ISSUE_TEMPLATE/");
const isSource = (f: string) => /^(src|src-tauri\/src)\/.*\.(ts|svelte|rs)$/.test(f);
const isHistorical = (f: string) => HISTORICAL.some((h) => f === h || f.startsWith(h));

/** Blank out comments, keeping line numbers. */
function withoutComments(source: string): string {
  const blank = (m: string) => m.replace(/[^\n]/g, " ");
  return source
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/(^|\s)\/\/[^\n]*/g, blank);
}

function read(file: string): string {
  const text = readFileSync(file, "utf8");
  // A blockquote's own ">" would read as an arrow where a line wraps.
  return isSource(file) ? withoutComments(text) : text.replace(/\n>+ ?/g, "\n");
}

const files = tracked.filter((f) => (isDoc(f) || isSource(f)) && !isHistorical(f));

/** Everything the client can show, with line breaks and spacing flattened. */
const shown = tracked
  .filter((f) => /^src\/client\/.*\.(svelte|ts)$/.test(f))
  .map((f) => withoutComments(readFileSync(f, "utf8")))
  .join("\n")
  .replace(/\s+/g, " ");

const ARROW = String.raw`\s*(?:\*\*)?\s*(?:→|->|&gt;|>)\s*(?:\*\*)?\s*`;
const PATH = new RegExp(
  String.raw`(\w+ )?\bSettings${ARROW}([A-Z][^→\n*]*(?:\n[^→\n*]*)?)(?:${ARROW}([A-Z][^→*|"()\n]*))?`,
  "g",
);

interface Direction {
  where: string;
  text: string;
  page: string | undefined;
  control: string | undefined;
}

function directions(file: string, text: string): Direction[] {
  const found: Direction[] = [];
  for (const m of text.matchAll(PATH)) {
    if (/^(System|Windows) $/.test(m[1] ?? "")) continue;
    if (NOT_OURS.some((n) => text.startsWith(n, (m.index ?? 0) + (m[1]?.length ?? 0)))) continue;
    const named = m[2].replace(/\s+/g, " ").trim();
    found.push({
      where: `${file}:${text.slice(0, m.index).split("\n").length}`,
      text: m[0].replace(/\s+/g, " ").slice(0, 120),
      page: PAGES.find((p) => named.startsWith(p)),
      control: m[3]
        ?.split(/[.,;:`\]]| (?:and|to|in|on|button|shows|runs|is) /)[0]
        .replace(/\s+/g, " ")
        .trim(),
    });
  }
  return found;
}

const all = files.flatMap((f) => directions(f, read(f)));

describe("directions to a setting", () => {
  it("reads both the docs and the app's own text", () => {
    expect(all.filter((d) => d.where.startsWith("docs/")).length).toBeGreaterThan(40);
    expect(all.filter((d) => d.where.startsWith("src/")).length).toBeGreaterThan(10);
    expect(all.filter((d) => d.control).length).toBeGreaterThan(20);
  });

  it("catches a page that is gone and a control that is not on screen", () => {
    const [page] = directions("x.md", "turn it on in **Settings → Network → Restart server**.");
    expect(page.page).toBeUndefined();
    const [control] = directions("x.md", "**Settings → Server → Restart the thing**.");
    expect(control).toMatchObject({ page: "Server", control: "Restart the thing" });
    expect(shown).not.toContain("Restart the thing");
  });

  it("names a page Settings has", () => {
    expect(all.filter((d) => !d.page).map((d) => `${d.where} ${d.text}`)).toEqual([]);
  });

  it("names something the client shows", () => {
    const missing = all.filter((d) => d.control && !shown.includes(d.control));
    expect(missing.map((d) => `${d.where} "${d.control}"`)).toEqual([]);
  });

  it("uses no retired label", () => {
    const hits = files.flatMap((f) => [...read(f).matchAll(RETIRED)].map((m) => `${f}: ${m[0]}`));
    expect(hits).toEqual([]);
  });

  it("the page list here is the dialog's", () => {
    const labels = [
      ...readFileSync("src/client/settings/tabs.ts", "utf8").matchAll(/label: "(.*)"/g),
    ];
    expect(labels.map((m) => m[1])).toEqual(PAGES);
    expect(new Set(Object.values(SETTINGS_SECTIONS).map((s) => s.page)).size).toBe(PAGES.length);
  });
});
