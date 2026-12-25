import type { PublishedDisplayKind } from "../../shared/ownership-published";

/**
 * Glyphs for the tab's owner mark (#2665), keyed by the holder's display kind,
 * plus `"unowned"`. The mark carries no text of its own; who holds the
 * document is in its `title`, accessible name and popover, and the glyph is the
 * at-a-glance cue.
 *
 * Path data lives here and `TabItem` inlines the SVG (the codebase's convention,
 * see `panels/annotation-type-icon.ts`). Paths are authored for a **24x24
 * viewBox**, drawn with `stroke="currentColor"`, `fill="none"`, round caps, as
 * `status/CwdDriftPill.svelte` draws its folder. The consumer sets explicit
 * `width`/`height`: a viewBox alone sizes an `<svg>` at 300x150.
 */
type OwnerGlyphKey = PublishedDisplayKind | "unowned";

const OWNER_GLYPHS: Record<OwnerGlyphKey, readonly string[]> = {
  // A prompt: chevron and cursor.
  terminal: ["M5 7l5 5-5 5", "M12 17h7"],
  // A desktop window with its title bar.
  "Claude Desktop": [
    "M3 6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
    "M3 9h18",
  ],
  // A plug: some other MCP client.
  "other app": ["M9 3v5", "M15 3v5", "M6 8h12v3a6 6 0 0 1-12 0z", "M12 17v4"],
  // A four-point spark: Tandem's own Claude.
  "Tandem's Claude": ["M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2z"],
  // Code chevrons: Tandem's managed OpenCode ACP agent.
  OpenCode: ["M8 7l-4 5 4 5", "M16 7l4 5-4 5", "M13.5 5l-3 14"],
  // A hexagon with a cursor: Tandem's managed Codex.
  "Tandem's Codex": ["M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9z", "M9 10l2.5 2L9 14", "M13 15h3"],
  // An empty seat: a dashed circle.
  unowned: [
    "M12 4a8 8 0 0 1 2.1.3",
    "M17.7 6.3a8 8 0 0 1 1.4 1.8",
    "M19.9 11a8 8 0 0 1-.2 3",
    "M17.7 17.7a8 8 0 0 1-1.8 1.4",
    "M13 19.9a8 8 0 0 1-3-.2",
    "M6.3 17.7a8 8 0 0 1-1.4-1.8",
    "M4.1 13a8 8 0 0 1 .2-3",
    "M6.3 6.3a8 8 0 0 1 1.8-1.4",
  ],
};

export function ownerGlyph(displayKind: PublishedDisplayKind | null): readonly string[] {
  return OWNER_GLYPHS[displayKind ?? "unowned"];
}
