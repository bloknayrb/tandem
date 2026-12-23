import { disabledControlStyle } from "../utils/colors";
import "./settings-card.css";

/**
 * Inline style of a selectable card in Settings. The element must also have
 * `class="settings-card"`, which carries the cross-fade and its reduced-motion
 * guard (#1530).
 */
export function settingsCardStyle(selected: boolean, disabled: boolean): string {
  return [
    "flex: 1;",
    "padding: var(--tandem-space-2);",
    "min-height: 24px;",
    `border: 2px solid ${selected ? "var(--tandem-accent)" : "var(--tandem-border)"};`,
    "border-radius: var(--tandem-r-3);",
    `background: ${disabled ? "var(--tandem-surface-muted)" : selected ? "var(--tandem-accent-bg)" : "var(--tandem-surface)"};`,
    disabledControlStyle(disabled),
    "text-align: center;",
    "font-size: 11px;",
    `color: ${disabled ? "var(--tandem-fg-subtle)" : selected ? "var(--tandem-accent-fg-strong)" : "var(--tandem-fg-muted)"};`,
    `font-weight: ${selected ? 600 : 400};`,
  ].join(" ");
}
