/**
 * Which color set the Console theme wears. Per computer (localStorage), like
 * its sounds. `classic` is the original orange and lilac; `slate` is the grey
 * and blue set in index.html's `[data-console-colors="slate"]` block.
 *
 * `createTheme` mirrors the value onto `<html data-console-colors>`. The
 * attribute does nothing outside Console, so it stays put across themes.
 */
const KEY = "tandem:console-colors";

export type ConsoleColors = "classic" | "slate";
export const CONSOLE_COLORS: readonly ConsoleColors[] = ["classic", "slate"];
export const CONSOLE_COLORS_LABEL: Record<ConsoleColors, string> = {
  classic: "Classic",
  slate: "Slate",
};

function read(): ConsoleColors {
  try {
    return localStorage.getItem(KEY) === "slate" ? "slate" : "classic";
  } catch {
    return "classic";
  }
}

class ConsoleColorSettings {
  current = $state<ConsoleColors>(read());
  /** False once a write was refused: the choice lasts until the window closes. */
  remembered = $state(true);

  set(colors: ConsoleColors): void {
    this.current = colors;
    try {
      localStorage.setItem(KEY, colors);
      this.remembered = true;
    } catch {
      this.remembered = false;
    }
  }
}

/** Read its fields at call time; never destructure it. */
export const consoleColors = new ConsoleColorSettings();
