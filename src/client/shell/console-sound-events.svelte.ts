import { untrack } from "svelte";
import type { Annotation } from "../../shared/types";
import type { ActivityItem } from "../hooks/useNotifications.svelte";
import type { ChatSound } from "../hooks/useTandemSettings";
import { playChime } from "../notifications/chimes";
import { listenForClicks } from "./console-clicks";
import { consoleSoundSettings } from "./console-sound-settings.svelte";
import {
  type ConsoleSound,
  playConsoleSound,
  preloadConsoleSounds,
  stopConsoleSounds,
} from "./console-sounds";

/**
 * Turns what happens in the app into Console sounds. Every watcher takes the
 * first value it sees as a baseline, also when the theme or the switch comes
 * on, so loading a document or reconnecting is silent. Previous values are
 * plain variables and all playing is untracked: no watcher can re-run itself.
 */
export interface ConsoleSoundDeps {
  sync: {
    readonly ctrlInitialSyncComplete: boolean;
    readonly connected: boolean;
    readonly activeTabId: string | null;
    readonly annotations: readonly Annotation[];
  };
  ai: {
    readonly launcherRunning: boolean;
    readonly launcherBusy: boolean;
    readonly sessionCount: number | null;
  };
  notifications: { readonly activity: readonly ActivityItem[] };
  save: { readonly saving: boolean; readonly lastSaveOk: boolean };
  isConsole(): boolean;
  isWindowActive(): boolean;
  getMode(): string;
  /** What is on screen, by name; one turning true is a display opening. */
  getOpenPanels(): Readonly<Record<string, boolean>>;
  /** The document the annotations belong to; a new object is a new baseline. */
  getAnnotationDoc(): object | null;
}

/** An event older than this is history: a replay, or a document's first load. */
const FRESH_MS = 10_000;
const TURN_OVER_MS = 1_500;
const RED_ALERT_MS = 3_000;
/** A quiet client drops out of the session count after 60 s and returns; that is not a visitor. */
const SESSION_MEMORY_MS = 5 * 60_000;

export interface ConsoleSounds {
  /** The reply sound: Console's own while its sounds are on, the chosen chime otherwise. */
  playReply(sound: ChatSound, volume: number): void;
  /** Wrap what handles Claude's new replies: a turn that brought one needs no end-of-turn sound. */
  withReplyNoted<A extends unknown[]>(handle: (...args: A) => void): (...args: A) => void;
  /** Wrap a Save As so its success sounds like any other save. */
  withSavedSound<A extends unknown[]>(
    save: (...args: A) => Promise<boolean>,
  ): (...args: A) => Promise<boolean>;
}

export function createConsoleSounds(deps: ConsoleSoundDeps): ConsoleSounds {
  // Derived, so a step of the volume slider does not re-run every watcher.
  const on = $derived(deps.isConsole() && consoleSoundSettings.audible);
  const isOn = () => on;
  let lastReplyAt = Number.NEGATIVE_INFINITY;

  /**
   * For everything but replies and the red alert: a hidden window keeps quiet.
   * News from Claude or the server sounds in every visible window, like a reply
   * to an absent user does.
   */
  const play = (sound: ConsoleSound) => {
    if (document.visibilityState !== "hidden") playConsoleSound(sound);
  };
  /** What the user did, in state every window shares: only the window they did it in. */
  const playOwn = (sound: ConsoleSound) => {
    if (document.hasFocus()) play(sound);
  };

  /**
   * Run `onChange` when `read` returns something new while sounds are on. A
   * null is "not known": it neither sounds nor becomes a baseline.
   */
  function watch<T>(read: () => T | null, onChange: (now: T, before: T) => void): void {
    let before: T | null = null;
    $effect(() => {
      const now = isOn() ? read() : null;
      untrack(() => {
        const was = before;
        if (!isOn()) before = null;
        else if (now !== null) before = now;
        if (now !== null && was !== null && now !== was) onChange(now, was);
      });
    });
  }

  $effect(() => {
    if (!isOn()) return;
    untrack(preloadConsoleSounds);
    const stopClicks = listenForClicks(document, () => untrack(isOn), play);
    const onSend = () => play("send");
    window.addEventListener("tandem:addressed-ai", onSend);
    return () => {
      stopClicks();
      window.removeEventListener("tandem:addressed-ai", onSend);
      stopConsoleSounds();
    };
  });

  const { sync, ai, save } = deps;
  watch(
    () => (sync.ctrlInitialSyncComplete ? sync.activeTabId : null),
    () => play("tab"),
  );
  watch(
    () => (sync.ctrlInitialSyncComplete ? deps.getMode() : null),
    () => playOwn("toggle"),
  );
  watch(deps.getOpenPanels, (now, before) => {
    if (Object.keys(now).some((name) => now[name] && !before[name])) play("panel-open");
  });

  // Not `watch`: unlocking happens in another theme.
  const heard = new Map<string, number>();
  let activityKnown = false;
  $effect(() => {
    const items = deps.notifications.activity;
    untrack(() => {
      const fresh = items.filter((item) => heard.get(item.id) !== item.count);
      heard.clear();
      for (const item of items) heard.set(item.id, item.count);
      const sounds = activityKnown ? fresh.map(activitySound) : [];
      activityKnown = true;
      for (const sound of sounds) {
        if (sound === "activate") playConsoleSound(sound);
        else if (sound && isOn()) play(sound);
      }
    });
  });

  watch(
    () => save.saving,
    (saving) => {
      if (!saving && save.lastSaveOk) play("saved");
    },
  );

  let doc: object | null = null;
  let shownAt = 0;
  let statuses = new Map<string, Annotation["status"]>();
  $effect(() => {
    const nowDoc = deps.getAnnotationDoc();
    const annotations = isOn() ? sync.annotations : null;
    untrack(() => {
      if (nowDoc !== doc || annotations === null) {
        doc = annotations === null ? null : nowDoc;
        shownAt = Date.now();
        statuses = new Map();
      }
      const sounds = new Set((annotations ?? []).map((a) => annotationSound(a, statuses, shownAt)));
      statuses = new Map((annotations ?? []).map((a) => [a.id, a.status]));
      for (const sound of sounds) if (sound) (sound === "message" ? play : playOwn)(sound);
    });
  });

  let turnStartedAt = 0;
  let turnOver: ReturnType<typeof setTimeout> | undefined;
  // Tandem's own Claude only. Stopping is not the end of a turn, and starting
  // is not news.
  watch(
    () => (ai.launcherRunning ? (ai.launcherBusy ? "busy" : "idle") : "stopped"),
    (now, before) => {
      if (now === "stopped") {
        clearTimeout(turnOver);
        turnOver = undefined;
        return;
      }
      if (now === "busy") {
        const resumed = turnOver !== undefined;
        clearTimeout(turnOver);
        turnOver = undefined;
        if (resumed) return;
        turnStartedAt = Date.now();
        if (before === "idle") play("working");
        return;
      }
      if (before !== "busy") return;
      turnOver = setTimeout(() => {
        turnOver = undefined;
        if (isOn() && lastReplyAt < turnStartedAt) play("receive");
      }, TURN_OVER_MS);
    },
  );
  $effect(() => () => clearTimeout(turnOver));

  let counts: { at: number; count: number }[] = [];
  watch(
    () => ai.sessionCount,
    (count, before) => {
      const now = Date.now();
      counts.push({ at: now, count: before });
      counts = counts.filter((entry) => now - entry.at < SESSION_MEMORY_MS);
      if (counts.every((entry) => count > entry.count)) play("chime");
    },
  );

  // Once per outage, and only after a connection that worked.
  let wasConnected = false;
  $effect(() => {
    if (!isOn()) return;
    if (sync.connected) {
      // Fetches again whatever failed to load; the rest is cached.
      if (!wasConnected) untrack(preloadConsoleSounds);
      wasConnected = true;
      return;
    }
    if (!wasConnected) return;
    const timer = setTimeout(() => {
      wasConnected = false;
      playConsoleSound("red-alert");
    }, RED_ALERT_MS);
    return () => clearTimeout(timer);
  });

  return {
    playReply: (sound, volume) => {
      if (!isOn()) playChime(sound, volume);
      else if (sound !== "none" && volume > 0)
        playConsoleSound(deps.isWindowActive() ? "chirp" : "hail");
    },
    withReplyNoted:
      (handle) =>
      (...args) => {
        lastReplyAt = Date.now();
        handle(...args);
      },
    withSavedSound:
      (save) =>
      async (...args) => {
        const saved = await save(...args);
        if (saved && isOn()) play("saved");
        return saved;
      },
  };
}

function activitySound(item: ActivityItem): ConsoleSound | null {
  if (Date.now() - item.timestamp > FRESH_MS) return null;
  if (item.type === "theme-unlocked") return "activate";
  if (item.severity === "error") return "error";
  return item.type === "external-conflict" || item.type === "file-reloaded" ? "warning" : null;
}

function annotationSound(
  annotation: Annotation,
  before: ReadonlyMap<string, Annotation["status"]>,
  shownAt: number,
): ConsoleSound | null {
  const was = before.get(annotation.id);
  if (was === undefined) {
    const arrived = annotation.author === "claude" && annotation.timestamp > shownAt;
    return arrived && annotation.status === "pending" ? "message" : null;
  }
  if (was !== "pending" || annotation.suggestedText === undefined) return null;
  // Claude's own clean-up, and text deleted from under a suggestion, are not the user's decision.
  if (annotation.resolvedBy === "claude" || annotation.dismissReason) return null;
  if (annotation.status === "accepted") return "accept";
  return annotation.status === "dismissed" ? "dismiss" : null;
}
