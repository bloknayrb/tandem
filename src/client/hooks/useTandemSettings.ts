import {
  SELECTION_DWELL_DEFAULT_MS,
  SELECTION_DWELL_MAX_MS,
  SELECTION_DWELL_MIN_MS,
  TANDEM_SETTINGS_KEY,
} from "../../shared/constants";
import { type ModelProvider, VALID_MODEL_PROVIDERS } from "../../shared/models/contract.js";
import type { ShortcutChord } from "../actions/keybindings.js";
import { parseCustomShortcuts } from "../actions/shortcut-conflicts.js";
import {
  mergedTextSizePx,
  parseTextSizePx,
  TEXT_SIZES,
  type TextSizeSettings,
} from "../settings/text-size.js";

export type EditorFont = "serif" | "sans" | "mono";
export type Density = "compact" | "cozy" | "spacious";
export type PrimaryTab = "chat" | "annotations";
export type PanelOrder = "chat-editor-annotations" | "annotations-editor-chat";
/**
 * Reading-measure preset for the editor content track (Phase 3.5 Stage B).
 * Replaces the viewport-relative `editorWidthPercent` with a stable line
 * length: "narrow"/"comfortable"/"wide" map to ch widths (a measure that
 * holds the same number of characters per line regardless of rail state),
 * "full" keeps the old no-clamp behavior (content fills the available track).
 */
// Source of truth for the reading-measure union. Driving `EditorMeasure`,
// `EDITOR_MEASURE_CH`, and the runtime validator off one `as const` array means
// adding a fifth preset is a single edit — the type-checker propagates it
// through the `Record<EditorMeasure, …>` exhaustiveness on `EDITOR_MEASURE_CH`,
// and the `.includes()` validator below picks it up at runtime without a
// parallel `===` chain to forget. Mirrors `VALID_MODEL_PROVIDERS` (#659).
export const EDITOR_MEASURES = ["narrow", "comfortable", "wide", "full"] as const;
export type EditorMeasure = (typeof EDITOR_MEASURES)[number];

/**
 * Preset → CSS length for the grid's `--editor-measure` custom property. The
 * grid is set in the app's own font, so text above Medium widens it by the scale.
 */
export const EDITOR_MEASURE_CH: Readonly<Record<EditorMeasure, string>> = {
  narrow: "calc(58ch * var(--tandem-text-scale, 1))",
  comfortable: "calc(68ch * var(--tandem-text-scale, 1))",
  wide: "calc(82ch * var(--tandem-text-scale, 1))",
  full: "100%",
};

/** User-facing preset names, shared by Settings and the Display menu. */
export const EDITOR_MEASURE_LABEL: Readonly<Record<EditorMeasure, string>> = {
  narrow: "Narrow",
  comfortable: "Comfortable",
  wide: "Wide",
  full: "Full",
};

export type ThemePreference = "light" | "dark" | "warm" | "console" | "system";
/** Every saved value `theme` accepts; anything else falls back to the default. */
export const THEMES: readonly ThemePreference[] = ["light", "dark", "warm", "console", "system"];
/**
 * When `theme === "system"` and the OS reports a LIGHT appearance, this picks
 * which light-family theme to resolve to: the neutral `"light"` (default,
 * preserves prior behavior) or the paper-tone `"warm"` (#993). The dark branch
 * is unaffected — a dark OS appearance always resolves to `"dark"`.
 */
export type SystemLightVariant = "light" | "warm";
export type MarginLineReach = "hover" | "always";
export type SidecarRetryStrategy = "exponential" | "constant-2s";

/**
 * How much a chat-reply notification says (#2168). It shows on screen and, on
 * most OSes, on the lock screen, so the message text is opt-in: `"generic"` is
 * "Claude replied", `"document"` adds the file name, `"preview"` adds the text.
 */
export const CHAT_NOTIFICATION_CONTENTS = ["generic", "document", "preview"] as const;
export type ChatNotificationContent = (typeof CHAT_NOTIFICATION_CONTENTS)[number];
/**
 * App-played reply sounds (#2168): blends of recorded instruments, defined in
 * `notifications/chimes.ts`. The synthesized `chime`, `bell`, `pop` and `ping`
 * of 0.29–0.32 were retired; a saved one is not in this list, so both parse
 * paths' `isOneOf(CHAT_SOUNDS, …)` coerce it to `DEFAULTS.chatSound` with no
 * migration step (and no schema bump, so a downgrade resets only the sound).
 */
export const CHAT_SOUNDS = [
  "none",
  "marimba-glock",
  "harp-glock",
  "piano-vibes",
  "vibes-low-marimba",
  "glock-to-vibes",
  "balafon-chimes",
  "xylo-chimes",
  "harp-vibes-glock",
  "chimes-low-harp",
] as const;
export type ChatSound = (typeof CHAT_SOUNDS)[number];

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function clampVolume(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.min(100, Math.round(value)))
    : fallback;
}

/**
 * Provider tag for entries in the Models registry (#659). The source of truth
 * moved to `src/shared/models/contract.ts` (#1123 M1a) so the server-side
 * registry (`src/server/models/`) and the client agree on one enum; re-exported
 * here so every existing `from "./useTandemSettings.js"` import still resolves.
 *
 * The registry tracks AI providers Tandem calls OUT to; it is orthogonal to the
 * `IntegrationConfig` schema (MCP clients that connect IN). The two don't compete.
 */
export type { ModelProvider };
export { VALID_MODEL_PROVIDERS };

/**
 * Models registry entry shape.
 *
 * **API keys never live in this object.** A local model's key is saved by the
 * server in `model-keys.json` (#2778) via `POST /api/models/secrets/:ref`;
 * only the opaque `apiKeyRef` is persisted to localStorage. Reading a key
 * requires a server-side resolve — there is no GET secrets endpoint.
 *
 * Legacy `apiKey` plaintext entries (schemaVersion ≤ 6) are detected by
 * `parseModels` and surfaced via the transient `_legacyApiKey` field so the
 * UI can prompt a one-shot migration to keychain. `_legacyApiKey` is never
 * written back — `mergeAndClampSettings` drops it on every persist.
 */
export interface ModelRegistryEntry {
  /** Stable identifier, generated via `crypto.randomUUID()`. */
  id: string;
  provider: ModelProvider;
  /** User-facing label. */
  displayName: string;
  /** Provider's own model identifier (e.g. "claude-opus-4-7", "gpt-4o", "llama3.1:70b"). */
  modelId: string;
  /**
   * Opaque reference to a saved API key (base64url, ≤ 64 chars). The key itself
   * is in `model-keys.json`, or for an old cloud entry in the OS keychain.
   */
  apiKeyRef?: string;
  /** Local providers only (`LOCAL_MODEL_PROVIDERS` in `shared/models/contract.ts`). */
  endpoint?: string;
  enabled: boolean;
  params?: Record<string, number | string | boolean>;
  /**
   * **Transient, never persisted.** Set by `parseModels` when a legacy v6
   * blob carried a plaintext `apiKey`. The UI shows a one-shot migration
   * prompt that POSTs the key to the keychain and rewrites the entry with
   * `apiKeyRef`. Stripped by `mergeAndClampSettings` on every write so the
   * plaintext never round-trips back to disk.
   */
  _legacyApiKey?: string;
}

/** Per-entry cap so a corrupt or hand-edited blob can't run the merge cost up. */
const MAX_MODELS = 50;

export interface TandemSettings extends TextSizeSettings {
  leftPanelVisible: boolean;
  rightPanelVisible: boolean;
  schemaVersion: number;
  primaryTab: PrimaryTab;
  panelOrder: PanelOrder;
  editorMeasure: EditorMeasure;
  selectionDwellMs: number;
  showAuthorship: boolean;
  reduceMotion: boolean;
  theme: ThemePreference;
  /**
   * When `theme === "system"` and the OS reports a LIGHT appearance, resolve to
   * this light-family theme (#993). Default `"light"` preserves prior behavior;
   * `"warm"` lets the user keep the paper tone while still tracking the OS dark
   * flip. Ignored when `theme !== "system"` and when the OS reports dark.
   */
  systemLightVariant: SystemLightVariant;
  accentHue: number;
  editorFont: EditorFont;
  /**
   * Per-format editor-font overrides (#811). Keyed by the normalized document
   * `format` string (`md` / `html` / `txt` — see `detectFormat`),
   * NOT raw extensions. A present entry overrides the global `editorFont`;
   * absence falls through to the global setting (no seeded default). See
   * `resolveFont`.
   */
  fontByExtension: Partial<Record<string, EditorFont>>;
  /**
   * Default folder new files are saved into when the user runs "Save As" on
   * the desktop app (#1023). `null` means "no folder chosen" — Save As then
   * falls back to the Claude working folder (if an integration is
   * configured), then the OS home directory. Desktop-only: in the browser,
   * Save As is a download and ignores this. Stored as an absolute path string.
   */
  defaultSaveDirectory: string | null;
  density: Density;
  highContrast: boolean;
  annotationPatterns: boolean;
  selectionToolbar: boolean;
  // 1.11: when false, the persistent floating formatting bar is hidden. The
  // always-full selection popup mirrors every bar control, so formatting stays
  // reachable while hidden (and Ctrl+Z/Y still drive undo/redo). Default true.
  formattingBarVisible: boolean;
  // When true, hovering a closed rail floats its panel over the editor (without
  // reflowing it); clicking the edge/peek zone while floating pins it. When
  // false, the rails only reveal on click (the classic 14→28px peek-grow on
  // hover returns). Default true.
  railHoverReveal: boolean;
  soloRailHidden: boolean;
  degradedBannerDelayMs: number;
  // Reconnect backoff curve for the Hocuspocus providers. Both strategies keep
  // auto-reconnect ON (the stale-tab generation-gate recovery depends on it);
  // they only change the timing. Consumed in yjsSync via `backoffOptionsFor`.
  sidecarRetryStrategy: SidecarRetryStrategy;
  // #649: opt-in Word-style margin view; the next field hides it while the right panel is PINNED.
  marginView: boolean;
  hideMarginWithRightPanel: boolean;
  /** When a margin card's line runs on under the text to the words it is about. */
  marginLineReach: MarginLineReach;
  // #596 → 1.13: per-annotation-type display toggles (split from the old single
  // showAnnotationDecorations). When false, suppresses that type's inline marks
  // in the editor; side-panel cards stay. Display-only — `showNotes:false` hides
  // the user's own note marks in their own view but never affects ADR-027.
  showComments: boolean;
  showHighlights: boolean;
  showNotes: boolean;
  // #981: show raw markdown passthrough (footnotes, reference links, inline
  // HTML) in the editor. Display-only: it is saved either way. Default on.
  showRawMarkdown: boolean;
  // #1738: wrap long lines in the Markdown source view. Display-only, default off.
  sourceViewLineWrap: boolean;
  showSoftBreaks: boolean; // a .md's line ends inside a paragraph, as breaks
  // 1.13: transient master "mute all decorations" overlay (clean reading view).
  // Suppresses all decoration rendering without clobbering the per-type prefs,
  // so restoring returns exactly the prior set. Editing a per-type row auto-unmutes.
  decorationsMuted: boolean;
  // #659: AI provider registry. API keys are saved by the server, via
  // `POST /api/models/secrets/:ref`; the
  // entries here only carry the opaque `apiKeyRef`.
  models: ModelRegistryEntry[];
  /**
   * Id of the default model entry (`null` when none set or when the
   * referenced entry was deleted). `mergeAndClampSettings` enforces
   * referential integrity — a stale id is silently coerced to `null`.
   */
  defaultModelId: string | null;
  /**
   * User-remapped keyboard shortcuts (ADR-041). Keyed by
   * `RemappableShortcutId`; the value is the chord that overrides that
   * action's default. `parseCustomShortcuts` re-validates on every load/merge,
   * dropping any entry that isn't a remappable id, isn't a well-formed chord,
   * isn't bindable, collides with a reserved chord (`RESERVED_CHORDS`) or a
   * fixed matcher branch (`claimedByFixedShortcut`), or duplicates a
   * higher-priority id's chord.
   */
  customShortcuts: Record<string, ShortcutChord>;
  /**
   * Opt-in Tiptap Typography extension (smart quotes/dashes/ellipsis as you
   * type). Input-rules-only — never rewrites existing content, never touches
   * the schema. Default `false` (A4).
   */
  smartTypography: boolean;
  /**
   * Native browser spellcheck underlines in the editor content. Mirrors the
   * `spellcheck` DOM attribute on `.tandem-editor`. Default `true` (A5).
   */
  spellcheck: boolean;
  /**
   * Tab-strip sizing. `true` (default) clamps every tab to one width via
   * `.tab-flip.uniform`'s matched `min-width`/`max-width` — a CSS-only pin on
   * the wrapper, deliberately not on the name span, since the span is absent
   * during inline rename and a read-only tab's badge sits outside it. `false`
   * sizes each tab to its own filename via a measured per-tab floor in
   * `DocumentTabs`, growing to the name span's 240px cap. Display-only.
   */
  uniformTabWidth: boolean;
  /**
   * Show the editor's custom scroll pill — a proximity-faded thumb overlaying
   * the document scroll area's right edge. `true` (default) renders it and
   * hides the native scrollbar; `false` falls back to the native bar, which
   * `scroll-fade.css` opts this surface out of its scrollbar-hiding gate to
   * allow. Both halves matter: without the fallback, "off" would mean no scroll
   * affordance at all. Display-only.
   */
  scrollPill: boolean;
  /**
   * OS notification when a Claude chat reply arrives while Tandem is not the
   * focused window (#2168). Desktop: `tauri-plugin-notification`. Browser: the
   * Web Notifications API, which additionally needs the browser's permission —
   * requested only from an explicit click in Settings → Notifications.
   */
  chatNotifications: boolean;
  /** What the notification says. Default `"document"`; see `ChatNotificationContent`. */
  chatNotificationContent: ChatNotificationContent;
  /**
   * Draw attention to an unfocused window on a Claude reply: flash the taskbar
   * icon / bounce the dock until focused (desktop), or an `(N)` unread count in
   * the tab title (browser).
   */
  chatAttentionFlash: boolean;
  /** Chime played on a Claude reply, focused or not. `"none"` is silent. */
  chatSound: ChatSound;
  /** Chime volume, 0–100. */
  chatSoundVolume: number;
  /**
   * A visible window counts as the one you're using, for marking replies read
   * and for notification decisions. Default `false`: only the focused window
   * does. For people who keep Tandem open beside other apps — a visible but
   * unfocused window then chimes without posting a notification.
   */
  chatSeenWhenVisible: boolean;
  /**
   * **DO NOT** set this from product code. Internal marker stamped by
   * `loadSettings` when the on-disk `schemaVersion` is newer than this
   * client knows how to migrate. `createTandemSettings` short-circuits
   * `updateSettings` on read-only settings so a downgraded client cannot
   * clobber a newer client's models / keys / future fields.
   */
  _readOnly?: boolean;
}

/** The two reading presets the Display menu writes (#1705/#1706). */
export type DisplayPrefsUpdate = Partial<
  Pick<TandemSettings, "textSize" | "textSizePx" | "editorMeasure">
>;

// OS-level reduced-motion preference — used as the default so users who have
// already opted in at the system level don't see any animations on first run.
function prefersReducedMotion(): boolean {
  try {
    if (typeof window === "undefined") return false;
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

const DEFAULTS: TandemSettings = {
  leftPanelVisible: false,
  rightPanelVisible: true,
  schemaVersion: 23,
  primaryTab: "annotations",
  panelOrder: "chat-editor-annotations",
  editorMeasure: "comfortable",
  selectionDwellMs: SELECTION_DWELL_DEFAULT_MS,
  showAuthorship: true,
  reduceMotion: false,
  textSize: "m",
  textSizePx: null,
  theme: "system",
  systemLightVariant: "light",
  accentHue: 275,
  editorFont: "sans",
  fontByExtension: {},
  defaultSaveDirectory: null,
  density: "cozy",
  highContrast: false,
  annotationPatterns: false,
  selectionToolbar: true,
  formattingBarVisible: true,
  railHoverReveal: true,
  soloRailHidden: true,
  degradedBannerDelayMs: 30000,
  sidecarRetryStrategy: "exponential",
  marginView: false,
  hideMarginWithRightPanel: true,
  marginLineReach: "hover",
  showComments: true,
  showHighlights: true,
  showNotes: true,
  showRawMarkdown: true,
  sourceViewLineWrap: false,
  showSoftBreaks: false,
  decorationsMuted: false,
  models: [],
  defaultModelId: null,
  customShortcuts: {},
  smartTypography: false,
  spellcheck: true,
  uniformTabWidth: true,
  scrollPill: true,
  chatNotifications: true,
  chatNotificationContent: "document",
  chatAttentionFlash: true,
  chatSound: "vibes-low-marimba",
  chatSoundVolume: 60,
  chatSeenWhenVisible: false,
};

/** Max length of an opaque keychain ref (matches server-side `REF_MAX_LENGTH`). */
const MAX_KEY_REF_LENGTH = 64;
/** Plaintext `apiKey` cap kept only for the legacy-detection branch on read. */
const MAX_LEGACY_API_KEY_LENGTH = 512;

/**
 * Strip a corrupt or hand-edited `models` array down to entries that match
 * the known shape, capping at `MAX_MODELS`. Unknown top-level fields on
 * each entry are dropped — keeping a controlled set of keys prevents a
 * downstream consumer from accidentally trusting an attacker-supplied
 * `__proto__` or whatever else might appear in a poked-at localStorage
 * blob.
 */
function parseModels(raw: unknown): ModelRegistryEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: ModelRegistryEntry[] = [];
  for (const entry of raw) {
    if (out.length >= MAX_MODELS) break;
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    if (
      typeof e.id !== "string" ||
      e.id.length === 0 ||
      e.id.length > 64 ||
      typeof e.provider !== "string" ||
      !VALID_MODEL_PROVIDERS.includes(e.provider as ModelProvider) ||
      typeof e.displayName !== "string" ||
      e.displayName.length > 256 ||
      typeof e.modelId !== "string" ||
      e.modelId.length === 0 ||
      e.modelId.length > 256 ||
      typeof e.enabled !== "boolean"
    ) {
      continue;
    }
    const cleaned: ModelRegistryEntry = {
      id: e.id,
      provider: e.provider as ModelProvider,
      displayName: e.displayName,
      modelId: e.modelId,
      enabled: e.enabled,
    };
    if (
      typeof e.apiKeyRef === "string" &&
      e.apiKeyRef.length > 0 &&
      e.apiKeyRef.length <= MAX_KEY_REF_LENGTH &&
      /^[A-Za-z0-9_-]+$/.test(e.apiKeyRef)
    ) {
      cleaned.apiKeyRef = e.apiKeyRef;
    } else if (typeof e.apiKey === "string" && e.apiKey.length <= MAX_LEGACY_API_KEY_LENGTH) {
      // Legacy plaintext key from a pre-v7 blob. Surface to the UI via the
      // transient `_legacyApiKey` so the user can complete a one-shot
      // migration to the keychain. Never written back — `mergeAndClampSettings`
      // strips the field on every persist.
      cleaned._legacyApiKey = e.apiKey;
    }
    if (typeof e.endpoint === "string" && e.endpoint.length <= 2048) cleaned.endpoint = e.endpoint;
    if (e.params && typeof e.params === "object" && !Array.isArray(e.params)) {
      const params: Record<string, number | string | boolean> = {};
      for (const [k, v] of Object.entries(e.params)) {
        if (typeof v === "number" || typeof v === "string" || typeof v === "boolean") {
          params[k] = v;
        }
      }
      cleaned.params = params;
    }
    out.push(cleaned);
  }
  return out;
}

const VALID_EDITOR_FONTS: readonly EditorFont[] = ["serif", "sans", "mono"];

/**
 * Strip a corrupt or hand-edited `fontByExtension` map down to entries whose
 * value is a valid {@link EditorFont}. Keys are arbitrary format strings
 * (`md` / `html` / etc.); an unknown key is harmless since `resolveFont` only
 * ever looks up the active document's format. `__proto__`-style keys are
 * dropped via the explicit guard so a poked-at blob can't pollute the
 * resolved object's prototype.
 */
function parseFontByExtension(raw: unknown): Partial<Record<string, EditorFont>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Partial<Record<string, EditorFont>> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (typeof k !== "string" || k.length === 0 || k.length > 32) continue;
    if (typeof v === "string" && VALID_EDITOR_FONTS.includes(v as EditorFont)) {
      out[k] = v as EditorFont;
    }
  }
  return out;
}

/**
 * Read and normalize settings from localStorage.
 *
 * Exported for unit testing. All numeric values are clamped to their valid
 * ranges on load so corrupted storage cannot wedge the app at an invalid
 * setting. Non-numeric or missing values fall back to the default via the
 * `Number(x) || DEFAULT` idiom (note: this treats `0` as falsy, which is
 * intentional — `0` is not a valid dwell or width anyway). `accentHue` is
 * the exception: hue 0 (red) is valid, so it uses an explicit `typeof`
 * range check instead.
 *
 * Migrations chain forward through every known version. Each `if` runs at
 * most once per load; the chain finishes at `CURRENT_SCHEMA_VERSION`. An
 * on-disk version greater than what this client knows is loaded
 * defensively as `_readOnly: true` — `updateSettings` skips writes on
 * read-only settings so a downgraded client can't clobber a newer client's
 * data (most notably the Models registry's plaintext API keys; see
 * `SettingsModelsTab.svelte`).
 *
 * **Field-preservation contract for migration authors (#941).** Every step
 * MUST spread the prior object (`{ ...parsed, ... }`) and only set/delete the
 * fields it owns — never rebuild `parsed` from scratch. A later-added field
 * (e.g. `marginView`, #649) needs NO migration step of its own: it rides
 * through every spread untouched and is read off `parsed` by
 * `normalizeKnownFields` with a default for the absent case. Rebuilding the
 * object instead of spreading is the only way a user-set field silently
 * resets across a version bump; the regression suite in
 * `tests/client/use-tandem-settings-migration.test.ts` asserts the full set
 * survives a v2→current bump so that mistake fails loudly. (The user-visible
 * "settings reset on update" report in #941 was the Tauri WebView clearing
 * localStorage on app update — the blob is gone, not mis-migrated — which is
 * outside this layer's reach.)
 *
 * v1→v2: `layout`/`panelHidden` → `leftPanelVisible`/`rightPanelVisible`.
 * v2→v3: introduce `models: []`. No legacy shape to migrate from.
 * v3→v4: left rail is locked to outline-only. Non-outline tabs in
 *   `leftRailTabs` move to `rightRailTabs` (append, dedupe) so the user's
 *   intent is preserved instead of silently discarded.
 * v4→v5: the cross-rail picker is gone. Both `leftRailTabs` and
 *   `rightRailTabs` are dropped from the schema. Left is locked to outline;
 *   right is hard-coded to Annotations + Chat in the UI.
 * v5→v6: drop `showIntegrationWizard` (the wizard now auto-opens based on
 *   server-side first-run detection; the "Reopen wizard" button in
 *   Settings → AI Assistant replaces the toggle). Dismissal state lives in
 *   its own localStorage key `tandem:wizard-dismissed`, separate from
 *   `tandem:settings` (orthogonal lifecycle).
 * v6→v7: introduce `defaultModelId: null` and switch `ModelRegistryEntry`
 *   secret storage from plaintext `apiKey` → opaque `apiKeyRef` (OS
 *   keychain). The migration step itself is structural — it sets
 *   `defaultModelId` based on the first enabled entry and leaves any
 *   plaintext `apiKey` values in place so `parseModels` can surface them
 *   via the transient `_legacyApiKey` field for the in-UI migration prompt.
 *   This is the load-bearing #659 step.
 * v7→v8: introduce `showAnnotationDecorations: true` (#596). Default
 *   preserves prior visual behavior; users opt in to suppress inline
 *   annotation marks in the editor.
 * v8→v9 (1.13): split the single `showAnnotationDecorations` into per-type
 *   `showComments` / `showHighlights` / `showNotes` + a transient
 *   `decorationsMuted` master overlay. The old flag was a persistent "all
 *   marks off" preference, so it maps onto all three per-type flags by
 *   intent (mute stays off). This migration sets values (derives three
 *   fields from one) rather than being a pure version bump.
 * v9→v10 (1.11): introduce `formattingBarVisible: true`. Pure version bump —
 *   default preserves today's always-shown bar; normalizeKnownFields coerces.
 * v10→v11: introduce `customShortcuts: {}` (ADR-041, remappable keyboard
 *   shortcuts). Structural no-op like v7→v8 — `normalizeKnownFields` runs
 *   `parseCustomShortcuts` on whatever is present, dropping invalid /
 *   reserved-colliding entries.
 * v11→v12 (Phase 3.5 Stage B): replace the viewport-relative
 *   `editorWidthPercent` (40–100) with the `editorMeasure` reading-measure
 *   preset. `%` and `ch` aren't comparable units, so the mapping is
 *   intentionally coarse: a default-untouched blob (`editorWidthPercent ===
 *   100`, or the field absent entirely) → `"full"` (preserve today's
 *   full-width feel for the silent majority); any explicit non-100 width →
 *   `"comfortable"` (the new default, an accepted one-time approximate reset).
 *   `editorWidthPercent` is deleted on read and listed in REMOVED_FIELDS so it
 *   can't resurrect via forward-compat.
 * v12→v13: introduce `fontByExtension: {}` (#811, per-format editor font).
 *   Cross-branch fold-in — master shipped this as its own v9→v10 while the
 *   design-system umbrella independently used v10–v12; renumbered to v13 to keep
 *   the migration chain monotonic. Structural no-op — `normalizeKnownFields`
 *   runs `parseFontByExtension` on whatever is present, so the field's value is
 *   safe regardless of the version step. Empty default preserves fresh-install
 *   behavior: with no override, `resolveFont` falls back to the global
 *   `editorFont`.
 * v13→v14: introduce `systemLightVariant: "light"` (#993). Structural no-op —
 *   pure version bump; `normalizeKnownFields` defaults a missing field to
 *   `"light"` (preserving prior behavior: system-light always resolved to the
 *   neutral `light` theme) and preserves an explicit `"warm"`.
 * v14→v15: introduce `railHoverReveal: true` (hover-reveal floating rails).
 *   Cross-branch fold-in — the rail feature branched while v14 was the head and
 *   independently reused v14; renumbered to v15 to keep the chain monotonic now
 *   that #993's `systemLightVariant` owns v14. Pure version bump —
 *   `normalizeKnownFields` defaults a missing field to true, preserving the new
 *   hover-to-float behavior for existing users.
 * v16→v17 (A4/A5, UX writing experience): introduce BOTH `smartTypography:
 *   false` (opt-in Tiptap Typography extension) and `spellcheck: true`
 *   (native browser spellcheck underlines) in a single combined bump — two
 *   independent fields landing in the same PR share one version step rather
 *   than each claiming its own. Pure version bump for both — do NOT set
 *   either field here (that would clobber an explicit override);
 *   `normalizeKnownFields` defaults a missing `smartTypography` to `false`
 *   and a missing `spellcheck` to `true`, and preserves any explicit value
 *   already present on the blob.
 * v17→v18: introduce `uniformTabWidth: true` (settings-driven tab-strip
 *   sizing). Pure version bump — do NOT set the field here (that would clobber
 *   an explicit override); `normalizeKnownFields` defaults a missing field to
 *   `true`, preserving the uniform strip existing users already see when the
 *   strip is crowded, and preserves an explicit `false`.
 * v18→v19: introduce `scrollPill: true` (the editor's proximity-faded scroll
 *   thumb). Pure version bump — do NOT set the field here (that would clobber
 *   an explicit override); `normalizeKnownFields` defaults a missing field to
 *   `true` so upgrading users gain the affordance without opting in, and
 *   preserves an explicit `false`.
 * v19→v20: remove `defaultMode` (#1623). It was stored, validated, migrated
 *   and unit-tested, and read by nothing — the live mode has always come from
 *   the `tandem:mode` localStorage key that the mode toggle writes, so a user
 *   who set Solo here never started in Solo. Rather than wire it up, the
 *   setting and its Settings → Collaboration radiogroup were deleted:
 *   persisting the toggle already expresses the same intent, and two sources
 *   for one preference can only disagree. The field is deleted on read and
 *   listed in REMOVED_FIELDS so it cannot resurrect via forward-compat.
 * v20→v21: introduce the chat-reply notification fields (#2168) —
 *   `chatNotifications: true`, `chatNotificationContent: "document"`,
 *   `chatAttentionFlash: true`, `chatSound: "chime"`, `chatSoundVolume: 60`,
 *   `chatSeenWhenVisible: false` — in one combined bump.
 * v21→v22: introduce `hideMarginWithRightPanel: true`.
 * v22→v23: introduce `marginLineReach: "hover"`. All pure bumps — do NOT set fields here;
 *   `normalizeKnownFields` fills each missing default and keeps explicit values.
 */
export const CURRENT_SCHEMA_VERSION = 23;

/**
 * Closed string-enum fields whose unknown value from a newer client is coerced
 * to the default on a forward-compat load — `loadSettings` warns for each.
 */
const CLOSED_ENUM_FIELDS = ["editorMeasure", "chatNotificationContent", "chatSound"] as const;

/**
 * Validate + clamp every known field on a parsed settings blob.
 *
 * Single source of clamp truth for `loadSettings`. Used by:
 *   1. The standard return path (post-migration, schemaVersion ≤ v3).
 *   2. The forward-compat read-only branch (schemaVersion > v3).
 *
 * Both call sites must produce identical normalization of known fields
 * — otherwise a forward-compat load could leak garbage values
 * (`accentHue: 9999`, `theme: "neon"`) into the running UI.
 *
 * v5 (Wave I): `leftRailTabs` and `rightRailTabs` no longer exist. The
 * `loadSettings` migration strips them on read; this helper does not
 * surface them.
 *
 * v6 (#477 PR 3c-ii-b): `showIntegrationWizard` no longer exists. The
 * `loadSettings` migration strips it on read; the field never reaches the
 * running UI.
 */
function normalizeKnownFields(parsed: Record<string, unknown>): TandemSettings {
  return {
    leftPanelVisible: parsed.leftPanelVisible === true,
    rightPanelVisible: parsed.rightPanelVisible !== false,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    // Reads a MISSING key as `"chat"` while `DEFAULTS.primaryTab` (:260) is
    // `"annotations"` -- do not copy this line as the pattern. `reduceMotion`
    // (:567) also diverges from its `DEFAULTS` entry, but deliberately: the
    // blob-less path at the bottom of `loadSettings` resolves it the same way,
    // so the two agree on what a user actually gets. This field is the one
    // where they do not.
    //
    // It is drift -- `6e82388` flipped the default and left this line alone --
    // and it is LEFT AS IS deliberately. It is reachable only from a blob that
    // omits the key: a hand-written test fixture, or the partial blob this
    // file synthesises when `JSON.parse` yields a non-object. Never from a
    // normal write, since `updateSettings`
    // (`useTandemSettings.svelte.ts`) persists the full merged object, and a
    // blob-less first run returns `DEFAULTS` without entering this validator.
    // Flipping it would silently move the opening rail tab for every E2E spec
    // that seeds a partial blob, to fix a condition no user reaches. Those
    // specs are the dependents, and `tests/e2e/helpers.ts`'s
    // `switchToAnnotationsTab` is what absorbs it today.
    primaryTab: parsed.primaryTab === "annotations" ? "annotations" : "chat",
    panelOrder:
      parsed.panelOrder === "annotations-editor-chat"
        ? "annotations-editor-chat"
        : "chat-editor-annotations",
    editorMeasure: isOneOf(EDITOR_MEASURES, parsed.editorMeasure)
      ? parsed.editorMeasure
      : DEFAULTS.editorMeasure,
    selectionDwellMs: Math.max(
      SELECTION_DWELL_MIN_MS,
      Math.min(
        SELECTION_DWELL_MAX_MS,
        Number(parsed.selectionDwellMs) || SELECTION_DWELL_DEFAULT_MS,
      ),
    ),
    showAuthorship: parsed.showAuthorship === false ? false : DEFAULTS.showAuthorship,
    reduceMotion:
      typeof parsed.reduceMotion === "boolean" ? parsed.reduceMotion : prefersReducedMotion(),
    textSize: isOneOf(TEXT_SIZES, parsed.textSize) ? parsed.textSize : DEFAULTS.textSize,
    textSizePx: parseTextSizePx(parsed.textSizePx),
    theme: isOneOf(THEMES, parsed.theme) ? parsed.theme : DEFAULTS.theme,
    systemLightVariant: parsed.systemLightVariant === "warm" ? "warm" : DEFAULTS.systemLightVariant,
    accentHue:
      typeof parsed.accentHue === "number" && parsed.accentHue >= 0 && parsed.accentHue <= 360
        ? parsed.accentHue
        : DEFAULTS.accentHue,
    editorFont:
      parsed.editorFont === "serif" || parsed.editorFont === "sans" || parsed.editorFont === "mono"
        ? parsed.editorFont
        : DEFAULTS.editorFont,
    fontByExtension: parseFontByExtension(parsed.fontByExtension),
    // Trim to a non-empty absolute path or coerce to null. Returning it here
    // also auto-adds `defaultSaveDirectory` to the forward-compat `knownKeys`.
    defaultSaveDirectory:
      typeof parsed.defaultSaveDirectory === "string" && parsed.defaultSaveDirectory.trim()
        ? parsed.defaultSaveDirectory.trim()
        : null,
    density:
      parsed.density === "compact" || parsed.density === "cozy" || parsed.density === "spacious"
        ? parsed.density
        : DEFAULTS.density,
    highContrast: parsed.highContrast === true,
    annotationPatterns: parsed.annotationPatterns === true,
    selectionToolbar: parsed.selectionToolbar === false ? false : DEFAULTS.selectionToolbar,
    formattingBarVisible:
      parsed.formattingBarVisible === false ? false : DEFAULTS.formattingBarVisible,
    railHoverReveal: parsed.railHoverReveal === false ? false : DEFAULTS.railHoverReveal,
    soloRailHidden: parsed.soloRailHidden === false ? false : DEFAULTS.soloRailHidden,
    degradedBannerDelayMs:
      typeof parsed.degradedBannerDelayMs === "number" &&
      parsed.degradedBannerDelayMs >= 5000 &&
      parsed.degradedBannerDelayMs <= 120000
        ? parsed.degradedBannerDelayMs
        : DEFAULTS.degradedBannerDelayMs,
    sidecarRetryStrategy:
      parsed.sidecarRetryStrategy === "exponential" || parsed.sidecarRetryStrategy === "constant-2s"
        ? parsed.sidecarRetryStrategy
        : DEFAULTS.sidecarRetryStrategy,
    marginView: parsed.marginView === true,
    hideMarginWithRightPanel: parsed.hideMarginWithRightPanel !== false, // absent → true
    marginLineReach: parsed.marginLineReach === "always" ? "always" : DEFAULTS.marginLineReach,
    showComments: parsed.showComments === false ? false : DEFAULTS.showComments,
    showHighlights: parsed.showHighlights === false ? false : DEFAULTS.showHighlights,
    showNotes: parsed.showNotes === false ? false : DEFAULTS.showNotes,
    showRawMarkdown: parsed.showRawMarkdown === false ? false : DEFAULTS.showRawMarkdown,
    sourceViewLineWrap: parsed.sourceViewLineWrap === true,
    showSoftBreaks: parsed.showSoftBreaks === true,
    decorationsMuted: parsed.decorationsMuted === true,
    models: parseModels(parsed.models),
    defaultModelId:
      typeof parsed.defaultModelId === "string" && parsed.defaultModelId.length > 0
        ? parsed.defaultModelId
        : null,
    // Validate against the CURRENT remappable + reserved sets so a stale
    // override that now collides with a newly-fixed shortcut is dropped here
    // rather than shadowing it via the matcher's override-first loop.
    // Returning it here also auto-adds `customShortcuts` to `knownKeys` for
    // the forward-compat passthrough.
    customShortcuts: parseCustomShortcuts(parsed.customShortcuts),
    smartTypography: parsed.smartTypography === true,
    spellcheck: parsed.spellcheck === false ? false : DEFAULTS.spellcheck,
    // Default-TRUE idiom (like `spellcheck` above, unlike `smartTypography`):
    // an absent key must load as `true`, or the shipped default never applies.
    uniformTabWidth: parsed.uniformTabWidth === false ? false : DEFAULTS.uniformTabWidth,
    scrollPill: parsed.scrollPill === false ? false : DEFAULTS.scrollPill,
    chatNotifications: parsed.chatNotifications === false ? false : DEFAULTS.chatNotifications,
    chatNotificationContent: isOneOf(CHAT_NOTIFICATION_CONTENTS, parsed.chatNotificationContent)
      ? parsed.chatNotificationContent
      : DEFAULTS.chatNotificationContent,
    chatAttentionFlash: parsed.chatAttentionFlash === false ? false : DEFAULTS.chatAttentionFlash,
    chatSound: isOneOf(CHAT_SOUNDS, parsed.chatSound) ? parsed.chatSound : DEFAULTS.chatSound,
    chatSoundVolume: clampVolume(parsed.chatSoundVolume, DEFAULTS.chatSoundVolume),
    chatSeenWhenVisible: parsed.chatSeenWhenVisible === true,
  };
}

export function loadSettings(): TandemSettings {
  let saved: string | null;
  try {
    saved = localStorage.getItem(TANDEM_SETTINGS_KEY);
  } catch {
    // localStorage unavailable (incognito/storage-disabled) — fall through.
    saved = null;
  }
  if (saved) {
    try {
      let parsed = JSON.parse(saved) as Record<string, unknown>;
      // Guard: JSON.parse("null") returns null (valid JSON but not a settings object).
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        parsed = { leftPanelVisible: false, rightPanelVisible: true, schemaVersion: 1 };
      }
      // Migration chain — fall-through per step. Each step's guard is
      // `=== N`, not `!== N+1`, so v1 data climbs v1→v2→v3→v4 in one load.
      const startingVersion = typeof parsed.schemaVersion === "number" ? parsed.schemaVersion : 1;
      if (startingVersion === 1) {
        // v1→v2: derive per-side visibility from old layout+panelHidden.
        const panelHidden = parsed.panelHidden === true;
        let leftPanelVisible = false;
        let rightPanelVisible = true;
        if (panelHidden) {
          leftPanelVisible = false;
          rightPanelVisible = false;
        } else if (parsed.layout === "three-panel") {
          leftPanelVisible = true;
          rightPanelVisible = true;
        } else if (parsed.layout === "tabbed-left") {
          leftPanelVisible = true;
          rightPanelVisible = false;
        }
        // "tabbed" or no recognizable layout → defaults (left hidden, right visible)
        parsed = { ...parsed, leftPanelVisible, rightPanelVisible, schemaVersion: 2 };
        delete parsed.layout;
        delete parsed.panelHidden;
      }
      if (parsed.schemaVersion === 2) {
        // v2→v3: introduce empty models registry. No legacy shape to read.
        parsed = { ...parsed, models: [], schemaVersion: 3 };
      }
      if (parsed.schemaVersion === 3) {
        // v3→v4 (historical): left rail was locked to outline-only via a
        // migration that moved displaced tabs to the right rail. v5 strips
        // both fields entirely; this step is now a no-op intermediate.
        parsed = { ...parsed, schemaVersion: 4 };
      }
      if (parsed.schemaVersion === 4) {
        // v4→v5: drop both `leftRailTabs` and `rightRailTabs`. The cross-rail
        // picker is gone; the left rail is hard-coded to outline, the right
        // rail is hard-coded to Annotations + Chat. Field strip is unconditional
        // (intent isn't recoverable — both surfaces are now fixed).
        const next: Record<string, unknown> = { ...parsed, schemaVersion: 5 };
        delete next.leftRailTabs;
        delete next.rightRailTabs;
        parsed = next;
      }
      if (parsed.schemaVersion === 5) {
        // v5→v6: drop `showIntegrationWizard`. The wizard now auto-opens via
        // server-side first-run detection; dismissal lives in its own
        // `tandem:wizard-dismissed` key.
        const next: Record<string, unknown> = { ...parsed, schemaVersion: 6 };
        delete next.showIntegrationWizard;
        parsed = next;
      }
      if (parsed.schemaVersion === 6) {
        // v6→v7: introduce `defaultModelId`. Pre-select the first enabled
        // entry as the default so an existing user with one model doesn't
        // need to revisit Settings. Plaintext `apiKey` values pass through
        // here unchanged — `parseModels` rewrites them into the transient
        // `_legacyApiKey` field that drives the one-shot migration banner.
        const rawModels = Array.isArray(parsed.models)
          ? (parsed.models as Array<Record<string, unknown>>)
          : [];
        const firstEnabled = rawModels.find((m) => typeof m?.id === "string" && m.enabled === true);
        parsed = {
          ...parsed,
          schemaVersion: 7,
          defaultModelId:
            firstEnabled && typeof firstEnabled.id === "string" ? firstEnabled.id : null,
        };
      }
      if (parsed.schemaVersion === 7) {
        // v7→v8: introduce `showAnnotationDecorations: true`. Default
        // preserves prior visual behavior; normalizeKnownFields handles
        // the actual coercion on a blob that already carries the field.
        parsed = { ...parsed, schemaVersion: 8 };
      }
      if (parsed.schemaVersion === 8) {
        // v8→v9: split the single `showAnnotationDecorations` into per-type
        // flags. The old flag meant "all marks off" (a persistent preference,
        // not a transient mute), so map `false` onto all three per-type flags
        // by intent; mute starts off. Sets values because it derives three
        // fields from one — normalizeKnownFields can't infer the split.
        const allOff = parsed.showAnnotationDecorations === false;
        const next: Record<string, unknown> = {
          ...parsed,
          showComments: allOff ? false : true,
          showHighlights: allOff ? false : true,
          showNotes: allOff ? false : true,
          decorationsMuted: false,
          schemaVersion: 9,
        };
        delete next.showAnnotationDecorations;
        parsed = next;
      }
      if (parsed.schemaVersion === 9) {
        // v9→v10: introduce `formattingBarVisible`. Pure version bump — do NOT
        // set the field here (that would clobber an explicit `false`).
        // normalizeKnownFields defaults a missing field to true and preserves
        // an explicit false.
        parsed = { ...parsed, schemaVersion: 10 };
      }
      if (parsed.schemaVersion === 10) {
        // v10→v11: introduce `customShortcuts: {}` (ADR-041). Structural no-op;
        // normalizeKnownFields runs `parseCustomShortcuts` on whatever the
        // blob already carries.
        parsed = { ...parsed, schemaVersion: 11 };
      }
      if (parsed.schemaVersion === 11) {
        // v11→v12: replace `editorWidthPercent` with the `editorMeasure` preset.
        // Synthesize the preset from the legacy width, preserving full-width for
        // the default-untouched majority and approximately resetting customized
        // widths to the new Comfortable default (% and ch aren't comparable).
        const next: Record<string, unknown> = { ...parsed, schemaVersion: 12 };
        // Cross-branch guard (mirrors the v9 reconciliation below): if a parallel
        // branch already wrote `editorMeasure` at v11, keep it — only synthesize
        // from the legacy field when the new one is absent.
        if (next.editorMeasure === undefined) {
          // An absent legacy field means the width was never customized (the v11
          // default was 100), so it's treated the same as an explicit 100 → "full".
          // Only an explicit non-100 width is an intentional customization that
          // gets the approximate reset to the new Comfortable default.
          const pct = parsed.editorWidthPercent;
          next.editorMeasure = pct === undefined || pct === 100 ? "full" : "comfortable";
        }
        // Explicit delete so the legacy field doesn't round-trip until the next
        // write; REMOVED_FIELDS additionally blocks it on the forward-compat path.
        delete next.editorWidthPercent;
        parsed = next;
      }
      // Cross-branch reconciliation guard (value-keyed, not version-keyed).
      // Parallel branches diverged on schemaVersion numbering, so a blob can
      // reach a version past v9 while still carrying the legacy
      // `showAnnotationDecorations` flag WITHOUT the v8→v9 split having run on it
      // (a pure version-bump step advanced it past v9 first). Re-derive the split
      // here, keyed on the field's value so an explicit "all marks off"
      // preference isn't silently reset to all-on. Only the `=== false` case is
      // lossy: true/absent already map onto the all-on defaults. No-op for blobs
      // that already split (per-type fields present). (`showAnnotationDecorations`
      // is dropped regardless by normalizeKnownFields, which only emits known keys.)
      if (parsed.showAnnotationDecorations === false && parsed.showComments === undefined) {
        parsed = { ...parsed, showComments: false, showHighlights: false, showNotes: false };
      }
      if (parsed.schemaVersion === 12) {
        // v12→v13: introduce `fontByExtension: {}` (#811). Cross-branch fold-in —
        // master shipped this as v9→v10, but the design-system umbrella had
        // independently used v10–v12, so it's renumbered to v13 to keep the chain
        // monotonic. Structural no-op; normalizeKnownFields runs
        // `parseFontByExtension`. Empty default keeps fresh-install behavior
        // intact (resolution falls back to defaults).
        parsed = { ...parsed, schemaVersion: 13 };
      }
      if (parsed.schemaVersion === 13) {
        // v13→v14: introduce `systemLightVariant: "light"` (#993). Pure version
        // bump — do NOT set the field here (that would clobber an explicit
        // "warm"). normalizeKnownFields defaults a missing field to "light"
        // (preserving prior behavior) and preserves an explicit "warm".
        parsed = { ...parsed, schemaVersion: 14 };
      }
      if (parsed.schemaVersion === 14) {
        // v14→v15: introduce `railHoverReveal` (hover-reveal floating rails).
        // Pure version bump — do NOT set the field here (that would clobber an
        // explicit `false`). normalizeKnownFields defaults a missing field to
        // true and preserves an explicit false.
        parsed = { ...parsed, schemaVersion: 15 };
      }
      if (parsed.schemaVersion === 15) {
        // v15→v16: remove `holdAnnotationsWhileOffline` (offline annotation
        // queuing was never built — the toggle was inert UI) and drop the
        // `"manual"` reconnect strategy (it would have had to disable
        // auto-reconnect — a finite maxAttempts — which the stale-tab
        // generation-gate recovery relies on staying ON; the wired strategies
        // keep maxAttempts:0 = retry forever. See yjsSync
        // `authenticationFailed → scheduleRebuild`).
        // The field strip + coercion are belt-and-suspenders: normalizeKnownFields
        // already drops the unknown key and no longer accepts `"manual"`, and
        // REMOVED_FIELDS blocks the forward-compat passthrough.
        const next: Record<string, unknown> = { ...parsed, schemaVersion: 16 };
        delete next.holdAnnotationsWhileOffline;
        if (next.sidecarRetryStrategy === "manual") next.sidecarRetryStrategy = "exponential";
        parsed = next;
      }
      if (parsed.schemaVersion === 16) {
        // v16→v17: introduce `smartTypography` and `spellcheck` (A4/A5).
        // Pure version bump for both — do NOT set either field here (that
        // would clobber an explicit override). normalizeKnownFields defaults
        // a missing `smartTypography` to false and a missing `spellcheck` to
        // true, and preserves explicit values already on the blob.
        parsed = { ...parsed, schemaVersion: 17 };
      }
      if (parsed.schemaVersion === 17) {
        // v17→v18: introduce `uniformTabWidth`. Pure version bump — do NOT set
        // the field here (that would clobber an explicit override).
        // normalizeKnownFields defaults a missing value to true.
        parsed = { ...parsed, schemaVersion: 18 };
      }
      if (parsed.schemaVersion === 18) {
        // v18→v19: introduce `scrollPill`. Pure version bump — do NOT set the
        // field here (that would clobber an explicit override).
        // normalizeKnownFields defaults a missing value to true.
        parsed = { ...parsed, schemaVersion: 19 };
      }
      if (parsed.schemaVersion === 19) {
        // v19→v20: remove `defaultMode` (#1623) — a setting nothing read. There
        // is no value to carry anywhere: the mode the user actually gets has
        // always come from `tandem:mode`, a separate key with its own
        // lifecycle, so a stored `"solo"` here was already inert and migrating
        // it into that key would CHANGE behaviour rather than preserve it.
        // The strip is belt-and-suspenders — normalizeKnownFields already drops
        // the unknown key, and REMOVED_FIELDS blocks the forward-compat
        // passthrough.
        const next: Record<string, unknown> = { ...parsed, schemaVersion: 20 };
        delete next.defaultMode;
        parsed = next;
      }
      if ([20, 21].includes(parsed.schemaVersion as number)) {
        // v20→v21 (#2168) to v22→v23: pure bumps, in one step for the complexity ceiling.
        parsed = { ...parsed, schemaVersion: 23 };
      }
      // Forward-compat: an on-disk version newer than what we can migrate
      // is loaded defensively and never written back. `_readOnly: true`
      // is the contract `createTandemSettings.updateSettings` checks.
      // The H2 security implication: a stale client on a newer-than-v3
      // settings blob would otherwise strip unknown future fields
      // (Models, integration metadata, etc.) on its first save.
      if (
        typeof parsed.schemaVersion === "number" &&
        parsed.schemaVersion > CURRENT_SCHEMA_VERSION
      ) {
        console.warn(
          `[tandem] settings schemaVersion=${parsed.schemaVersion} is newer than v${CURRENT_SCHEMA_VERSION}; loading defensively without writing.`,
        );
        // Surface forward-compat downgrades on closed-enum fields. Other
        // unknown future FIELDS pass through verbatim below (the futureFields
        // loop), but a closed-enum VALUE like `editorMeasure: "extra-wide"`
        // (introduced in a hypothetical v13) gets silently coerced to the
        // default by `normalizeKnownFields`. Without this warn the user
        // bouncing back to the older client would see "comfortable" with no
        // signal — indistinguishable from "user changed their mind." `_readOnly`
        // still blocks the write-back so the future-client state isn't damaged.
        const normalized = normalizeKnownFields(parsed);
        for (const field of CLOSED_ENUM_FIELDS) {
          const original = parsed[field];
          if (typeof original === "string" && original !== normalized[field]) {
            console.warn(
              `[tandem] ${field}=${JSON.stringify(original)} from newer client is unknown to v${CURRENT_SCHEMA_VERSION}; displaying as ${JSON.stringify(normalized[field])} (your setting is preserved on-disk).`,
            );
          }
        }
        // Preserve unknown future fields verbatim so a user bouncing back
        // to the newer client doesn't perceive a regression. `knownKeys`
        // is runtime-derived from the helper output (NOT the type), so
        // any field the current code doesn't actively normalize passes
        // through unmodified — exactly the contract `_readOnly: true`
        // advertises. Known fields are sanitized via the helper so
        // garbage like `accentHue: 9999` doesn't leak into the running UI.
        const knownKeys = new Set(Object.keys(normalized));
        // Explicitly-removed schema fields. Without this set, fields that
        // were stripped by a migration step (e.g. v4→v5 dropped
        // leftRailTabs / rightRailTabs, v5→v6 dropped showIntegrationWizard)
        // would leak through as "future fields" on a v99 forward-compat
        // blob, silently pinning a contract the migration intends to retire
        // and inheriting stale state into any future schema that reuses the
        // names.
        // One-way ratchet: removing an entry from this set requires bumping
        // CURRENT_SCHEMA_VERSION such that no older client ever observes
        // the resurrected field name on a write-through round-trip.
        const REMOVED_FIELDS = new Set([
          "leftRailTabs",
          "rightRailTabs",
          "showIntegrationWizard",
          "showAnnotationDecorations",
          "editorWidthPercent",
          "holdAnnotationsWhileOffline",
          "defaultMode",
        ]);
        const futureFields: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (!knownKeys.has(k) && k !== "_readOnly" && !REMOVED_FIELDS.has(k)) {
            futureFields[k] = v;
          }
        }
        return { ...normalized, ...futureFields, _readOnly: true };
      }
      return normalizeKnownFields(parsed);
    } catch (err) {
      // Corrupt blob — log so "my prefs reset" reports are diagnosable instead
      // of silently clobbered on the next write.
      console.warn("[tandem] settings JSON is corrupt, resetting to defaults:", err);
    }
  }
  return { ...DEFAULTS, reduceMotion: prefersReducedMotion() };
}

/**
 * Merge a partial update into the current settings and clamp numeric fields
 * to their valid ranges. Pure — no React, no storage — so the clamp-on-write
 * contract is directly testable.
 */
export function mergeAndClampSettings(
  prev: TandemSettings,
  partial: Partial<TandemSettings>,
): TandemSettings {
  const merged = { ...prev, ...partial };
  const parsedModels = parseModels(merged.models);
  return {
    ...merged,
    textSizePx: mergedTextSizePx(prev, partial),
    // Re-run the shape filter so a partial/corrupt in-memory update can't
    // persist a junk or reserved-colliding override. Callers pass the WHOLE
    // map (shallow-merge), so this validates the full set on every write.
    customShortcuts: parseCustomShortcuts(merged.customShortcuts),
    // Re-validate per-format overrides so a partial update can't persist a
    // junk value (e.g. `{ md: "comic-sans" }`).
    fontByExtension: parseFontByExtension(merged.fontByExtension),
    // Normalize the save folder on write so a blank/whitespace string can't
    // persist (and shadow the smart-default fallback) — coerce to null.
    defaultSaveDirectory:
      typeof merged.defaultSaveDirectory === "string" && merged.defaultSaveDirectory.trim()
        ? merged.defaultSaveDirectory.trim()
        : null,
    selectionDwellMs: Math.max(
      SELECTION_DWELL_MIN_MS,
      Math.min(SELECTION_DWELL_MAX_MS, merged.selectionDwellMs),
    ),
    accentHue: Number.isFinite(merged.accentHue)
      ? Math.max(0, Math.min(360, merged.accentHue))
      : DEFAULTS.accentHue,
    // Closed enum: an `as EditorMeasure` cast at a call site or a JSON-imported
    // preset payload can land a bogus string here. Reuse the on-load validator
    // so the clamp-on-write contract holds for `editorMeasure` the same way it
    // already holds for `accentHue` / `selectionDwellMs` / `defaultModelId`.
    editorMeasure: isOneOf(EDITOR_MEASURES, merged.editorMeasure)
      ? merged.editorMeasure
      : DEFAULTS.editorMeasure,
    degradedBannerDelayMs: Math.max(5000, Math.min(120000, merged.degradedBannerDelayMs)),
    chatNotificationContent: isOneOf(CHAT_NOTIFICATION_CONTENTS, merged.chatNotificationContent)
      ? merged.chatNotificationContent
      : DEFAULTS.chatNotificationContent,
    chatSound: isOneOf(CHAT_SOUNDS, merged.chatSound) ? merged.chatSound : DEFAULTS.chatSound,
    chatSoundVolume: clampVolume(merged.chatSoundVolume, DEFAULTS.chatSoundVolume),
    // Re-run the shape filter on `models` so an unsafe partial update (e.g.
    // hand-rolled call site that pushes an object missing `enabled`) can't
    // corrupt the array between persisted reads. `parseModels` strips
    // `_legacyApiKey` / `apiKey` plaintext fields, so persisted blobs never
    // re-acquire the legacy shape post-migration.
    models: parsedModels,
    // `defaultModelId` referential integrity: a stale id (entry deleted in
    // the same update, hand-edited blob, etc.) is coerced to `null` so
    // downstream consumers don't have to defend.
    defaultModelId:
      typeof merged.defaultModelId === "string" &&
      parsedModels.some((m) => m.id === merged.defaultModelId)
        ? merged.defaultModelId
        : null,
  };
}

/**
 * Resolve the effective editor font for a document of the given normalized
 * `format` (`md` / `html` / `txt` — see `detectFormat`).
 *
 * Resolution (post-#811 follow-up): two tiers only.
 *
 *   1. Per-format user override (`settings.fontByExtension[format]`; a `.pmd` falls back to `md`'s)
 *   2. Global setting (`settings.editorFont`)
 *
 * The previous third tier — `DEFAULT_FONT_BY_EXTENSION[format]` — was removed.
 * Seeded defaults silently overrode the user's global pick for un-customized
 * formats: changing the global font in Settings did nothing for
 * `.html` / `.txt` until the user clicked through every per-format radio group. The new contract: the global
 * setting is the true default; per-format overrides exist only where
 * the user has explicitly chosen one.
 *
 * A `null`/`undefined` format (no active tab) skips straight to the
 * global setting so the root font is never undefined during a Y.Doc swap.
 */
export function resolveFont(
  settings: Pick<TandemSettings, "fontByExtension" | "editorFont">,
  format: string | null | undefined,
): EditorFont {
  if (format) {
    const fonts = settings.fontByExtension;
    const override = fonts?.[format] ?? (format === "pmd" ? fonts?.md : undefined);
    if (override) return override;
  }
  return settings.editorFont;
}
