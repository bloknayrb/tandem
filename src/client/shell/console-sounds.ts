import { fetchBytes, getContext, loadClip } from "../notifications/chimes";
import { consoleSoundSettings } from "./console-sound-settings.svelte";

/**
 * Plays the Console theme's sounds: recreations, synthesized from scratch by
 * `scripts/chimes/console-synth.py`, in `public/chimes/console/`. Loading,
 * decoding and the audio context are `chimes.ts`'s; that context is shared with
 * the reply sounds, so nothing here may close it.
 *
 * **One action, one sound.** A click and the thing it causes both ask for a
 * sound. Within `SAME_ACTION_MS` the higher rank wins: it fades an earlier,
 * lower-ranked sound out, and a lower-ranked one arriving second is dropped.
 * A reply outranks everything but the red alert, so it is never silenced.
 */
const RANK = {
  "key-low": 0,
  "key-mid": 0,
  "key-high": 0,
  "key-soft": 0,
  tab: 1,
  toggle: 1,
  "panel-open": 1,
  scroll: 1,
  working: 2,
  receive: 2,
  message: 2,
  chime: 2,
  send: 2,
  accept: 2,
  dismiss: 2,
  saved: 2,
  activate: 3,
  warning: 3,
  error: 4,
  chirp: 5,
  hail: 5,
  "red-alert": 6,
} as const;

export type ConsoleSound = keyof typeof RANK;
export const CONSOLE_SOUNDS = Object.keys(RANK) as ConsoleSound[];

const SAME_ACTION_MS = 150;
/** A click's sound is wrong if it comes late; news still matters after a moment. */
const MAX_WAIT_MS = 400;
const MAX_NEWS_WAIT_MS = 2_000;
const FADE_S = 0.03;

interface Voice {
  sound: ConsoleSound;
  at: number;
  source: AudioBufferSourceNode;
  gain: GainNode;
}
interface Pending {
  sound: ConsoleSound;
  at: number;
}

let last: Voice | null = null;
// One slot: sounds asked for while audio is suspended would otherwise all play
// together once it resumes.
let pending: Pending | null = null;

const clip = (sound: ConsoleSound) => `console/${sound}`;

/**
 * Fetch every clip now. The files come from Tandem's own server, and the red
 * alert has to play once that server is gone. Safe before any user gesture.
 */
export function preloadConsoleSounds(): void {
  if (typeof fetch !== "function") return;
  for (const sound of CONSOLE_SOUNDS) fetchBytes(clip(sound)).catch(() => {});
}

/** Play a sound if the switch and volume allow it. Best-effort: never throws. */
export function playConsoleSound(sound: ConsoleSound): void {
  if (!consoleSoundSettings.audible || lostTo(sound, last)) return;
  const ctx = getContext();
  if (!ctx) return;
  void request(ctx, sound);
}

function lostTo(sound: ConsoleSound, other: Voice | Pending | null): boolean {
  if (!other || performance.now() - other.at >= SAME_ACTION_MS) return false;
  // Quick key presses each get their own beep; two equal events do not.
  return RANK[sound] < RANK[other.sound] || (RANK[sound] === RANK[other.sound] && RANK[sound] > 0);
}

async function request(ctx: AudioContext, sound: ConsoleSound): Promise<void> {
  if (pending && (RANK[pending.sound] > RANK[sound] || lostTo(sound, pending))) return;
  const maxWait = RANK[sound] >= RANK.activate ? MAX_NEWS_WAIT_MS : MAX_WAIT_MS;
  const mine: Pending = { sound, at: performance.now() };
  pending = mine;
  // `resume()` can stay unsettled for good; do not hold the slot for it.
  const expiry = setTimeout(() => {
    if (pending === mine) pending = null;
  }, maxWait);
  try {
    const [buffer] = await Promise.all([
      loadClip(ctx, clip(sound)),
      ctx.state === "running" ? undefined : ctx.resume(),
    ]);
    if (pending !== mine) return;
    if (ctx.state !== "running") return;
    if (consoleSoundSettings.audible && !lostTo(sound, last)) start(ctx, sound, buffer);
  } catch {
    // No output device, or a clip that would not load (`loadClip` says so once).
  } finally {
    clearTimeout(expiry);
    if (pending === mine) pending = null;
  }
}

function start(ctx: AudioContext, sound: ConsoleSound, buffer: AudioBuffer): void {
  const at = performance.now();
  if (last && at - last.at < SAME_ACTION_MS && RANK[last.sound] < RANK[sound]) fadeOut(ctx, last);
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  const gain = ctx.createGain();
  gain.gain.value = consoleSoundSettings.volume / 100;
  source.connect(gain).connect(ctx.destination);
  source.start();
  last = { sound, at, source, gain };
}

function fadeOut(ctx: AudioContext, voice: Voice): void {
  try {
    voice.gain.gain.setTargetAtTime(0, ctx.currentTime, FADE_S / 3);
    voice.source.stop(ctx.currentTime + FADE_S);
  } catch {
    // Already ended.
  }
}

/** Silence what is playing: the switch was turned off, or the theme was left. */
export function stopConsoleSounds(): void {
  pending = null;
  const ctx = last && getContext();
  if (last && ctx) fadeOut(ctx, last);
  last = null;
}
