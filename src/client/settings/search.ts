import { REMAPPABLE_LABELS, REMAPPABLE_SHORTCUT_IDS } from "../actions/keybindings";
import {
  SETTINGS_PAGES,
  SETTINGS_SECTIONS,
  type SettingsEnvironment,
  type SettingsSectionId,
} from "./destinations";
import type { SettingsTabId } from "./ids";

/** What decides which results show, and which say why they can't be used. */
export interface SettingsSearchFacts extends SettingsEnvironment {
  /** Settings were saved by a newer Tandem, so this window can't change them. */
  readOnly: boolean;
  marginCardsOff: boolean;
  replySoundOff: boolean;
}

type Fact = keyof SettingsSearchFacts;

interface Findable {
  /** Other things people call it, separated by commas. */
  words?: string;
  /** Shown beside the result: what it takes, or where it is once there. */
  note?: string;
  /** While the fact holds the control can't be used, for this reason. */
  off?: [when: Fact, why: string];
}

interface Control extends Findable {
  /** As the page shows it. */
  label: string;
  /** Shown only while this is true, or with `!`, only while it is false. */
  needs?: Fact | `!${Fact}`;
}

interface Section extends Findable {
  /** Stored with this window's preferences, which a newer Tandem can lock. */
  preference?: true;
  controls?: readonly Control[];
}

const CLAUDE_CODE = "Requires Claude Code";

/**
 * What search knows about each section: fixed text, never a value, path, key,
 * endpoint or anything the user typed. Typed over every section, so a new one
 * has to be described. `tests/client/settings-search.test.ts` checks each
 * control's label against the page that holds it.
 */
export const SETTINGS_SEARCH: Record<SettingsSectionId, Section> = {
  "display-name": { words: "name, author, username, profile, collaboration, cursor" },
  "default-folder": {
    preference: true,
    words: "default save folder, open folder, save as, directory, location, downloads, files",
  },
  startup: {
    words:
      "startup, boot, autostart, launch, login, log in, tray, computer starts, start with Windows, open at login",
  },

  theme: {
    preference: true,
    words: "color scheme, colour, light mode, dark mode, night mode, warm, match system",
  },
  "console-colors": { words: "console palette, color scheme, colour, classic, slate, grey, blue" },
  "accent-color": {
    preference: true,
    words: "hue, tint, colour",
    off: ["consoleTheme", "The Console theme keeps its own color"],
  },
  spacing: { preference: true, words: "density, space, compact, cozy, spacious" },
  "document-tabs": {
    preference: true,
    words: "file tabs",
    controls: [{ label: "Make document tabs the same width", words: "uniform tab width" }],
  },

  "document-text": {
    preference: true,
    words: "zoom, reading",
    controls: [
      { label: "Text size", words: "bigger text, larger text, smaller text, font size, px, zoom" },
      { label: "Editor font", words: "typeface, serif, sans, monospace" },
      { label: "Line width", words: "reading measure, line length, shorter lines, column" },
    ],
  },
  "font-by-file-type": {
    preference: true,
    words: "default font for, md, txt, extension, monospace, serif, markdown, html, plain text",
  },
  toolbars: {
    preference: true,
    words: "tool bar",
    controls: [
      { label: "Show formatting bar", words: "formatting toolbar, bold, hide toolbar" },
      {
        label: "Show toolbar when I select text",
        words:
          "floating selection toolbar, popup, pop up, turn off popup, hide popup, comment shortcut",
      },
    ],
  },
  typing: {
    preference: true,
    controls: [
      { label: "Spellcheck", words: "spelling, spell check, autocorrect" },
      { label: "Smart typography", words: "smart quotes, curly quotes, dashes, ellipses" },
    ],
  },
  markdown: {
    preference: true,
    controls: [
      { label: "Show raw Markdown in the formatted editor", words: "markup, footnotes, html" },
      {
        label: "Show line breaks inside paragraphs",
        words: "soft breaks, hard wrap, hand-wrapped, newlines, join lines",
      },
      {
        label: "Wrap long lines in Markdown source",
        words: "line wrap, word wrap, soft wrap, source view",
      },
    ],
  },
  scrolling: {
    preference: true,
    controls: [{ label: "Use the slim scrollbar", words: "scroll pill, scroll thumb, scroll bar" }],
  },

  "side-panels": {
    preference: true,
    words: "sidebar, side bar, rail, outline, collaboration",
    controls: [
      { label: "Default side-panel tab", words: "startup tab, start with chat, annotations" },
      { label: "Reveal closed panels on hover", words: "rail, outline, sidebar, side bar" },
      { label: "Hide side panel in Solo mode", words: "sidebar, side bar, rail" },
    ],
  },
  "margin-cards": {
    preference: true,
    words: "comments beside text",
    controls: [
      {
        label: "Show annotations in the margins",
        words: "margin annotation view, comments beside text",
      },
      {
        label: "Hide margin cards when the side panel is pinned open",
        off: ["marginCardsOff", "Needs “Show annotations in the margins”"],
      },
      {
        label: "Full line from a card to its words",
        words: "leader line, connector, trace, hover, mouse over, all the time",
        off: ["marginCardsOff", "Needs “Show annotations in the margins”"],
      },
    ],
  },
  "text-marks": {
    preference: true,
    words: "decorations, inline marks, colors, colours",
    controls: [
      { label: "Authorship colors", words: "who wrote, colours, hide" },
      { label: "Comments", words: "hide comments, comment marks" },
      { label: "Highlights", words: "hide highlights" },
      { label: "Notes (private)", words: "hide notes, private notes" },
    ],
  },
  "direct-edits": {
    words: "Claude, assistant, changes, track changes, undo, history",
    controls: [
      { label: "Review the AI's direct edits", words: "accept, reject, revert, keep, put back" },
    ],
  },

  contrast: {
    preference: true,
    words: "borders, readability",
    controls: [{ label: "High contrast" }],
  },
  motion: {
    preference: true,
    words: "animation, movement",
    controls: [
      { label: "Reduce motion", words: "stop animations, turn off animation, movement, flash" },
    ],
  },
  "annotation-patterns": {
    preference: true,
    words:
      "use pattern fills for annotations, color blind, colorblind, colour, texture, stripes, pattern fills",
  },

  replies: {
    preference: true,
    words: "allow, alerts, permission, Claude, desktop notifications",
    controls: [
      { label: "Show a notification", words: "alerts, turn off notifications, allow" },
      { label: "Notification content", words: "privacy, preview, lock screen" },
    ],
  },
  away: {
    preference: true,
    words: "unread, badge, focus, count",
    controls: [
      {
        label: "Flash the taskbar icon until you switch to Tandem",
        words: "unread, badge, blink",
        needs: "desktop",
      },
      {
        label: "Show the unread count in the tab title",
        words: "badge, browser tab",
        needs: "!desktop",
      },
      { label: "I keep Tandem visible beside other apps", words: "unread, read, focus" },
    ],
  },
  "reply-sound": {
    preference: true,
    words: "mute, silent, silence, audio, chime, stop sounds, turn off sound, preview",
    controls: [
      {
        label: "Volume",
        words: "louder, quieter",
        off: ["replySoundOff", "Choose a reply sound first"],
      },
    ],
  },
  "console-sounds": { words: "console volume, sound effects, beeps" },
  "test-notification": { words: "test alert, try" },

  "customize-shortcuts": {
    preference: true,
    words: "keyboard, keys, key bindings, remap, rebind, hotkeys, reset",
    // "Shortcut for", so "Save As…" here never outranks the setting people mean.
    controls: REMAPPABLE_SHORTCUT_IDS.map((id) => ({
      label: `Shortcut for “${REMAPPABLE_LABELS[id]}”`,
      words: "keyboard, key",
    })),
  },
  "fixed-shortcuts": {
    words: "keyboard, key bindings, formatting, undo, redo, bold, italic, heading, find",
  },

  "connect-app": {
    words:
      "integration wizard, setup, set up, connect AI, plugin, MCP, Claude Code, Claude Desktop, OpenCode",
  },
  "selection-delay": {
    preference: true,
    words: "selection sensitivity, dwell, highlight, how long before AI notices selected text",
  },
  "claude-folder": {
    words: "working directory, cwd, project folder, reminders",
    note: CLAUDE_CODE,
  },
  "managed-agent": {
    words: "managed CLI agent, background assistant, switch agent, Claude Code, OpenCode",
  },
  "opencode-startup": {
    words: "restart agent, start mode, relaunch, start automatically",
    note: "Requires OpenCode as the assistant Tandem runs",
  },
  "codex-startup": {
    words: "restart agent, start mode, relaunch, start automatically, OpenAI",
    note: "Requires Codex as the assistant Tandem runs",
  },
  "tandem-claude": {
    words:
      "Claude Code startup, start automatically, idle timeout, inactivity, background, stop Claude, account switch, safety check, auto mode, permission, can't edit",
    note: CLAUDE_CODE,
  },
  "real-time-updates": {
    words: "realtime, push, channel, plugin install, watch, monitor, wake",
    note: CLAUDE_CODE,
  },
  codex: {
    words: "OpenAI, ChatGPT, GPT, notify, real-time updates",
    controls: [{ label: "Wake Codex when I comment, reply or chat" }],
  },

  "chat-answerer": {
    words: "switch AI, Claude, chat model, local reply, who replies, connected assistant",
  },
  "local-models": {
    preference: true,
    words: "Ollama, LM Studio, llama.cpp, add model, edit model, delete model, default model",
    controls: [
      {
        label: "Model details",
        words: "API key, token, model id, endpoint, address, provider, LAN, server url",
        note: "Under Add model or Edit",
      },
    ],
  },
  "local-suggestions": {
    words: "let local models comment and suggest changes, AI editing, permissions",
  },

  "document-sync": {
    words: "network, offline, disconnected, reconnect, connection lost, status",
    controls: [
      { label: "Restart server", words: "sidecar, offline, disconnected", needs: "desktop" },
    ],
  },
  "connection-details": { words: "port, localhost, loopback, MCP, host, transport, http" },
  "server-advanced": {
    preference: true,
    words: "token rotation, auth token",
    controls: [
      { label: "Show a connection warning after", words: "degraded banner, delay" },
      { label: "Reconnect Strategy", words: "retry, backoff" },
    ],
  },

  "license-status": { words: "licence, trial, AI off, activation" },
  "activate-license": {
    words: "license key, licence key, buy, purchase, register, activation key",
  },
  "license-terms": { words: "licence, legal, license file, view license" },
  "remove-license": {
    words: "licence, deactivate, remove key",
    note: "Requires a license on this device",
  },

  "version-changes": {
    words: "about, release notes, updates, check for updates, new version",
    controls: [{ label: "Changelog", words: "release notes, what's new, update" }],
  },
  "learn-tandem": {
    words: "help, welcome, onboarding, manual, guide",
    controls: [
      { label: "View documentation", words: "help, docs, user guide" },
      { label: "Replay tutorial", words: "welcome, onboarding, getting started" },
    ],
  },
  troubleshooting: {
    words: "support, problem",
    controls: [
      { label: "Copy diagnostics", words: "support report, version info" },
      { label: "Open log folder", words: "logs, log files", needs: "desktop" },
      { label: "Report a bug", words: "issue, feedback, bug report, support" },
    ],
  },
  "app-details": {
    words: "version info, crash reports, storage, Sentry, privacy, MCP SDK, tools",
  },
};

/** What a page was called before, for people who still look for that. */
const OLD_PAGE_NAMES: Partial<Record<SettingsTabId, string>> = {
  collaboration: "collaboration",
  network: "network",
  about: "about",
};

/** Lower case, no accents or apostrophes, one space between words. */
export function normalizeSearch(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\p{M}'’]/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export interface SettingsSearchResult {
  section: SettingsSectionId;
  /** The section, or the control in it that matched. */
  label: string;
  page: string;
  /** What it needs, or why it can't be used right now. */
  note?: string;
}

interface Row extends Control {
  section: SettingsSectionId;
  isSection: boolean;
  preference: boolean;
  normalLabel: string;
  /** Words of its label and of `words`. */
  own: string[];
  /** Words of its section, for a control, and of its page. */
  around: string[];
}

// Pages and rows in the order the table lists them, which is the order shown.
const ROWS: Row[] = (Object.keys(SETTINGS_SECTIONS) as SettingsSectionId[]).flatMap((section) => {
  const { controls = [], preference = false, ...info } = SETTINGS_SEARCH[section];
  const { page, label } = SETTINGS_SECTIONS[section];
  const pageWords = `${SETTINGS_PAGES[page].label} ${OLD_PAGE_NAMES[page] ?? ""}`;
  const row = (item: Control, isSection: boolean): Row => ({
    ...item,
    section,
    isSection,
    preference,
    normalLabel: normalizeSearch(item.label),
    own: normalizeSearch(`${item.label} ${item.words ?? ""}`).split(" "),
    around: normalizeSearch(isSection ? pageWords : `${label} ${pageWords}`).split(" "),
  });
  return [row({ label, ...info }, true), ...controls.map((control) => row(control, false))];
});

/**
 * Words of a request rather than of a setting's name, such as "change my font".
 * Dropped only when the whole query finds nothing, because some do name one.
 */
const REQUEST_WORDS = new Set(
  "a an the my to for of in how do i can set change make turn switch on off enable disable increase decrease get".split(
    " ",
  ),
);

/** Lower is better; `null` is no match. */
function rank(row: Row, query: string): number | null {
  if (row.normalLabel === query) return 0;
  if (row.normalLabel.startsWith(query)) return 1;
  const has = (words: string[]) => (word: string) => words.some((w) => w.startsWith(word));
  const typed = query.split(" ");
  if (typed.every(has(row.own))) return 2;
  // A control needs a word of its own, or its section's name would list them all.
  if (!row.isSection && !typed.some(has(row.own))) return null;
  return typed.every(has([...row.own, ...row.around])) ? 3 : null;
}

function noteFor(row: Row, facts: SettingsSearchFacts): string | undefined {
  if (row.preference && facts.readOnly) return "Read-only here";
  if (row.off && facts[row.off[0]]) return row.off[1];
  return row.note;
}

function isShown({ needs }: Row, facts: SettingsSearchFacts): boolean {
  if (!needs) return true;
  return needs.startsWith("!") ? !facts[needs.slice(1) as Fact] : facts[needs as Fact];
}

/**
 * The settings a query finds, best first; ties keep the order of the pages.
 * Every word has to match, or, if that finds nothing, every word that isn't one
 * of `REQUEST_WORDS`.
 * `canReach` says whether a section can be gone to at all.
 */
export function searchSettings(
  text: string,
  facts: SettingsSearchFacts,
  canReach: (section: SettingsSectionId) => boolean,
): SettingsSearchResult[] {
  const query = normalizeSearch(text);
  if (!query) return [];
  const found = match(query, facts, canReach);
  if (found.length > 0) return found;
  const named = query.split(" ").filter((word) => !REQUEST_WORDS.has(word));
  return named.length > 0 ? match(named.join(" "), facts, canReach) : [];
}

function match(
  query: string,
  facts: SettingsSearchFacts,
  canReach: (section: SettingsSectionId) => boolean,
): SettingsSearchResult[] {
  return ROWS.flatMap((row) => {
    const score = rank(row, query);
    return score !== null && isShown(row, facts) && canReach(row.section) ? [{ row, score }] : [];
  })
    .sort((a, b) => a.score - b.score)
    .map(({ row }) => ({
      section: row.section,
      label: row.label,
      page: SETTINGS_PAGES[SETTINGS_SECTIONS[row.section].page].label,
      note: noteFor(row, facts),
    }));
}
