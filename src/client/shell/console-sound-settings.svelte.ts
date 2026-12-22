/**
 * The Console theme's sound switch and volume. Per computer (localStorage), and
 * separate from the reply sound under Notifications.
 *
 * On unless the user turned it off: Console is a hidden theme somebody has to
 * unlock and then pick, and its unlock has a sound of its own. The live value is
 * kept here, so a window whose storage refuses the write still obeys the switch.
 */
const SWITCH_KEY = "tandem:console-control-sounds";
const VOLUME_KEY = "tandem:console-control-volume";
export const DEFAULT_CONSOLE_VOLUME = 60;

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function readVolume(): number {
  const raw = read(VOLUME_KEY);
  const value = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);
  return Number.isFinite(value) ? clampVolume(value) : DEFAULT_CONSOLE_VOLUME;
}

function clampVolume(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value)));
}

class ConsoleSoundSettings {
  enabled = $state(read(SWITCH_KEY) !== "off");
  volume = $state(readVolume());
  /** False once a write was refused: the choice lasts until the window closes. */
  remembered = $state(true);
  private readonly refused = new Set<string>();

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.save(SWITCH_KEY, enabled ? "on" : "off");
  }

  setVolume(volume: number): void {
    this.volume = clampVolume(volume);
    this.save(VOLUME_KEY, String(this.volume));
  }

  private save(key: string, value: string): void {
    if (write(key, value)) this.refused.delete(key);
    else this.refused.add(key);
    this.remembered = this.refused.size === 0;
  }

  /** Would a Console sound be heard? */
  get audible(): boolean {
    return this.enabled && this.volume > 0;
  }
}

/** Read its fields at call time; never destructure it. */
export const consoleSoundSettings = new ConsoleSoundSettings();
