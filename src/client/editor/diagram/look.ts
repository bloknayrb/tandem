/** The page a diagram is drawn for: its color, and whether that is a dark one. */

export interface Look {
  dark: boolean;
  background: string;
}

const WHITE = "#ffffff";

/** `color` as `#rrggbb`, whatever CSS it is written in. Mermaid can't read `oklch()` or `Canvas`. */
function toHex(color: string): [string, number[]] | null {
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  // On white, which it stays if the canvas can't read the color or can see through it.
  for (const fill of [WHITE, color]) {
    ctx.fillStyle = fill;
    ctx.fillRect(0, 0, 1, 1);
  }
  const rgb = [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)];
  return [`#${rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`, rgb];
}

/** The surface the editor's text stands on now. Not the theme's name: high contrast has its own. */
export function readLook(): Look {
  const surface = getComputedStyle(document.documentElement).getPropertyValue("--tandem-surface");
  const found = surface.trim() ? toHex(surface.trim()) : null;
  if (!found) return { dark: false, background: WHITE };
  const [background, [r, g, b]] = found;
  return { dark: 0.299 * r + 0.587 * g + 0.114 * b < 128, background };
}

const ROOT_ATTRS = ["data-theme", "data-high-contrast", "data-console-colors"];

/** Calls `changed` whenever the look may have changed; answers how to stop. */
export function watchLook(changed: () => void): () => void {
  const observer = new MutationObserver(changed);
  observer.observe(document.documentElement, { attributeFilter: ROOT_ATTRS });
  // The system's own colors change no attribute.
  const system = ["(forced-colors: active)", "(prefers-color-scheme: dark)"].map((query) =>
    window.matchMedia?.(query),
  );
  for (const query of system) query?.addEventListener("change", changed);
  return () => {
    observer.disconnect();
    for (const query of system) query?.removeEventListener("change", changed);
  };
}
