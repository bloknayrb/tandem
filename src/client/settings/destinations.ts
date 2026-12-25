import type { SettingsTabId } from "./ids";

/** Each page's name and the sidebar heading it is listed under. */
export const SETTINGS_PAGES: Record<SettingsTabId, { label: string; group: string }> = {
  general: { label: "General", group: "Preferences" },
  appearance: { label: "Appearance", group: "Preferences" },
  editor: { label: "Editor", group: "Preferences" },
  collaboration: { label: "Panels & annotations", group: "Preferences" },
  accessibility: { label: "Accessibility", group: "Preferences" },
  notifications: { label: "Notifications", group: "Preferences" },
  shortcuts: { label: "Shortcuts", group: "Preferences" },
  "claude-code": { label: "AI Assistant", group: "AI" },
  models: { label: "Models & chat", group: "AI" },
  network: { label: "Server", group: "System & help" },
  license: { label: "License", group: "System & help" },
  about: { label: "Help & about", group: "System & help" },
};

/**
 * Every place inside Settings that a button, link or result can point at, in the
 * order the pages show them.
 *
 * Fixed text only: no value, path, key or endpoint belongs here. Nothing stores
 * a section's id, so sections can be merged or renamed freely.
 * `tests/client/settings-destinations.test.ts` mounts each page and fails on a
 * row with no heading, or a heading with no row.
 */
export interface SettingsSectionInfo {
  page: SettingsTabId;
  label: string;
  /** What has to be true for the section to exist at all. */
  needs?: keyof SettingsEnvironment;
}

/** The facts, known without asking the server, that decide which sections exist. */
export interface SettingsEnvironment {
  desktop: boolean;
  consoleTheme: boolean;
  managedAgents: boolean;
  /** Codex can be the assistant Tandem runs. */
  codexAgent: boolean;
}

export const SETTINGS_SECTIONS = {
  "display-name": { page: "general", label: "Display name" },
  "default-folder": { page: "general", label: "Default folder for Open and Save As" },
  startup: { page: "general", label: "Start Tandem at login", needs: "desktop" },

  theme: { page: "appearance", label: "Theme" },
  "console-colors": { page: "appearance", label: "Console colors", needs: "consoleTheme" },
  "accent-color": { page: "appearance", label: "Accent color" },
  spacing: { page: "appearance", label: "Spacing" },
  "document-tabs": { page: "appearance", label: "Document tabs" },

  "document-text": { page: "editor", label: "Document text" },
  "font-by-file-type": { page: "editor", label: "Font by file type" },
  toolbars: { page: "editor", label: "Toolbars" },
  typing: { page: "editor", label: "Typing" },
  markdown: { page: "editor", label: "Markdown" },
  scrolling: { page: "editor", label: "Scrolling" },

  "side-panels": { page: "collaboration", label: "Side panels" },
  "margin-cards": { page: "collaboration", label: "Margin cards" },
  "text-marks": { page: "collaboration", label: "Marks in the text" },
  "direct-edits": { page: "collaboration", label: "The AI's direct edits" },

  contrast: { page: "accessibility", label: "Contrast" },
  motion: { page: "accessibility", label: "Motion" },
  "annotation-patterns": { page: "accessibility", label: "Annotation patterns" },

  replies: { page: "notifications", label: "Chat and comment replies" },
  away: { page: "notifications", label: "When you're away" },
  "reply-sound": { page: "notifications", label: "Reply sound" },
  "console-sounds": { page: "notifications", label: "Console sounds", needs: "consoleTheme" },
  "test-notification": { page: "notifications", label: "Test notification" },

  "customize-shortcuts": { page: "shortcuts", label: "Customize shortcuts" },
  "fixed-shortcuts": { page: "shortcuts", label: "Fixed shortcuts" },

  "connect-app": { page: "claude-code", label: "Connect an app" },
  "managed-agent": {
    page: "claude-code",
    label: "Assistant Tandem runs",
    needs: "managedAgents",
  },
  "opencode-startup": { page: "claude-code", label: "OpenCode startup", needs: "managedAgents" },
  "codex-startup": { page: "claude-code", label: "Codex startup", needs: "codexAgent" },
  "tandem-claude": { page: "claude-code", label: "Tandem's Claude" },
  "claude-folder": { page: "claude-code", label: "Claude working folder" },
  "selection-delay": { page: "claude-code", label: "Selection delay" },
  "real-time-updates": { page: "claude-code", label: "Real-time updates" },
  codex: { page: "claude-code", label: "Codex" },

  "chat-answerer": { page: "models", label: "Who answers your chat" },
  "local-models": { page: "models", label: "Local models" },
  "local-suggestions": { page: "models", label: "Local comments & suggestions" },

  "document-sync": { page: "network", label: "Document sync" },
  "connection-details": { page: "network", label: "Connection details" },
  "server-advanced": { page: "network", label: "Advanced" },

  "license-status": { page: "license", label: "License status" },
  "activate-license": { page: "license", label: "Activate a license" },
  "license-terms": { page: "license", label: "Read license terms" },
  "remove-license": { page: "license", label: "Remove license" },

  "version-changes": { page: "about", label: "Version and changes" },
  "learn-tandem": { page: "about", label: "Learn Tandem" },
  troubleshooting: { page: "about", label: "Troubleshooting" },
  "app-details": { page: "about", label: "App details" },
} as const satisfies Record<string, SettingsSectionInfo>;

export type SettingsSectionId = keyof typeof SETTINGS_SECTIONS;

/** Where to go in Settings. Without `section`, just the page. */
export interface SettingsTarget {
  page: string;
  section?: SettingsSectionId | null;
}

/** A target for one section; its page comes from the table above. */
export function settingsSection(section: SettingsSectionId): SettingsTarget {
  return { page: SETTINGS_SECTIONS[section].page, section };
}

/** DOM id of a section's heading, for `aria-labelledby`. */
export function sectionHeadingId(section: SettingsSectionId): string {
  return `settings-section-${section}`;
}

/** Whether the section can exist here. `false` means nothing should offer it. */
export function sectionExists(section: SettingsSectionId, env: SettingsEnvironment): boolean {
  const { needs }: SettingsSectionInfo = SETTINGS_SECTIONS[section];
  return needs === undefined || env[needs];
}
