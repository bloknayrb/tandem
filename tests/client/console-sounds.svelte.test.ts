import { readdirSync, readFileSync } from "node:fs";
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clipUrl } from "../../src/client/notifications/chimes";
import { clickSound, keySound } from "../../src/client/shell/console-clicks";
import { createConsoleSounds } from "../../src/client/shell/console-sound-events.svelte";
import { consoleSoundSettings } from "../../src/client/shell/console-sound-settings.svelte";
import { stopConsoleSounds } from "../../src/client/shell/console-sounds";

let started: { sound: string; gain: number; stopped: boolean }[] = [];

/** A page's worth of Web Audio: records what starts, at what gain, and what is cut short. */
class FakeContext {
  state = "running";
  currentTime = 0;
  destination = {};
  resume = vi.fn(async () => {
    this.state = "running";
  });
  close() {}
  decodeAudioData = async (bytes: ArrayBuffer) => ({ name: new TextDecoder().decode(bytes) });
  createGain() {
    return { gain: { value: 1, setTargetAtTime: vi.fn() }, connect: (next: unknown) => next };
  }
  createBufferSource() {
    let gain = { gain: { value: Number.NaN } };
    const entry = { sound: "", gain: 0, stopped: false };
    const source = {
      buffer: null as { name: string } | null,
      connect: (next: typeof gain) => {
        gain = next;
        return next;
      },
      start: () => {
        entry.sound = source.buffer?.name ?? "?";
        entry.gain = gain.gain.value;
        started.push(entry);
      },
      stop: () => {
        entry.stopped = true;
      },
    };
    return source;
  }
}

const heard = () => started.map((s) => s.sound);
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  started = [];
  localStorage.clear();
  vi.stubGlobal("AudioContext", FakeContext);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const name = /console\/(.+)\.wav$/.exec(url)?.[1] ?? url;
      return new Response(name);
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

// A fresh copy of the modules, with nothing loaded yet. Only for what runs
// outside an effect: a fresh copy has its own Svelte runtime.
const player = async () => {
  vi.resetModules();
  return import("../../src/client/shell/console-sounds");
};
const settings = async () =>
  (await import("../../src/client/shell/console-sound-settings.svelte")).consoleSoundSettings;

describe("the sounds", () => {
  it("ships exactly one clip per sound", async () => {
    const { CONSOLE_SOUNDS } = await player();
    const files = readdirSync("public/chimes/console").sort();
    expect(files).toEqual(CONSOLE_SOUNDS.map((sound) => `${sound}.wav`).sort());
  });

  it("plays at the chosen volume, and not at all when off or at zero", async () => {
    const { playConsoleSound } = await player();
    const prefs = await settings();
    prefs.setVolume(40);
    playConsoleSound("tab");
    await settle();
    expect(started).toMatchObject([{ sound: "tab", gain: 0.4 }]);
    await settle(1000);
    prefs.setVolume(0);
    playConsoleSound("tab");
    prefs.setVolume(40);
    prefs.setEnabled(false);
    playConsoleSound("tab");
    await settle();
    expect(heard()).toEqual(["tab"]);
  });

  it("makes one sound per action: the more telling one", async () => {
    const { playConsoleSound } = await player();
    playConsoleSound("key-low");
    await settle(50);
    playConsoleSound("accept");
    await settle(50);
    playConsoleSound("key-low");
    playConsoleSound("saved");
    await settle();
    expect(heard()).toEqual(["key-low", "accept"]);
    expect(started[0].stopped).toBe(true);
    await settle(200);
    playConsoleSound("key-low");
    await settle(50);
    playConsoleSound("key-low");
    await settle();
    expect(heard()).toEqual(["key-low", "accept", "key-low", "key-low"]);
  });

  it("keeps the first of two equal events asked for at once", async () => {
    const { playConsoleSound } = await player();
    playConsoleSound("toggle");
    playConsoleSound("panel-open");
    await settle();
    expect(heard()).toEqual(["toggle"]);
  });

  it("never lets another event silence a reply", async () => {
    const { playConsoleSound } = await player();
    playConsoleSound("message");
    await settle(50);
    playConsoleSound("chirp");
    await settle();
    expect(heard()).toEqual(["message", "chirp"]);
  });

  it("does not pile up what was asked for while audio was suspended", async () => {
    const { playConsoleSound } = await player();
    const { getContext } = await import("../../src/client/notifications/chimes");
    const ctx = getContext() as unknown as FakeContext;
    ctx.state = "suspended";
    let release = () => {};
    ctx.resume.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = () => {
            ctx.state = "running";
            resolve();
          };
        }),
    );
    playConsoleSound("key-low");
    playConsoleSound("key-mid");
    playConsoleSound("key-high");
    await settle();
    release();
    await settle();
    expect(heard()).toEqual(["key-high"]);
  });

  it("is not held up for good by audio that never resumes", async () => {
    const { playConsoleSound } = await player();
    const { getContext } = await import("../../src/client/notifications/chimes");
    const ctx = getContext() as unknown as FakeContext;
    ctx.state = "suspended";
    ctx.resume.mockImplementation(() => new Promise<void>(() => {}));
    playConsoleSound("hail");
    await settle(2_100);
    ctx.state = "running";
    playConsoleSound("key-low");
    await settle();
    expect(heard()).toEqual(["key-low"]);
  });

  it("drops a click's sound that would come late", async () => {
    const { playConsoleSound } = await player();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 600));
        return new Response("late");
      }),
    );
    playConsoleSound("key-low");
    await settle(1000);
    expect(heard()).toEqual([]);
  });
});

it("can raise the red alert after the server that has its file is gone", async () => {
  const { playConsoleSound, preloadConsoleSounds } = await player();
  preloadConsoleSounds();
  await settle();
  vi.mocked(fetch).mockRejectedValue(new Error("server gone"));
  playConsoleSound("red-alert");
  await settle();
  expect(heard()).toEqual(["red-alert"]);
});

describe("the switch", () => {
  it("is on until turned off, and remembers", async () => {
    vi.resetModules();
    expect((await settings()).enabled).toBe(true);
    (await settings()).setEnabled(false);
    vi.resetModules();
    expect((await settings()).enabled).toBe(false);
  });

  it("still obeys when storage is refused, and says it won't last", async () => {
    const denied = () => {
      throw new Error("Storage disabled");
    };
    vi.resetModules();
    vi.stubGlobal("localStorage", { getItem: denied, setItem: denied });
    const prefs = await settings();
    prefs.setEnabled(false);
    expect(prefs).toMatchObject({ enabled: false, remembered: false, audible: false });
  });
});

it("keeps saying a choice won't last until that choice is saved", async () => {
  vi.resetModules();
  let refuse = true;
  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: () => {
      if (refuse) throw new Error("Quota exceeded");
    },
  });
  const prefs = await settings();
  prefs.setEnabled(false);
  refuse = false;
  prefs.setVolume(30);
  expect(prefs.remembered).toBe(false);
  prefs.setEnabled(false);
  expect(prefs.remembered).toBe(true);
});

describe("clicks", () => {
  it.each([
    ['<button id="t">B</button>', "key-low"],
    ['<button id="t" disabled>B</button>', null],
    ['<button id="t" aria-disabled="true">B</button>', null],
    ['<button aria-label="Close notes.md"><svg id="t"></svg></button>', "key-soft"],
    ['<div role="menu"><button id="t" role="menuitem">Cut</button></div>', "key-mid"],
    ['<div data-testid="settings-modal"><button id="t">Dark</button></div>', "key-mid"],
    ['<div role="menu"><button id="t" class="highlight-picker-swatch"></button></div>', "key-high"],
    ['<button id="t" data-testid="find-next-btn"></button>', "scroll"],
    ['<input id="t" type="checkbox">', "key-mid"],
    ['<div data-testid="settings-modal"><input id="t" type="range"></div>', null],
    ['<label id="t">Name <input type="checkbox"></label>', null],
    ['<p id="t">Text</p>', null],
  ])("%s", (html, sound) => {
    document.body.innerHTML = html;
    expect(clickSound(document.getElementById("t"))).toBe(sound);
  });
});

it.each(["find-input", "outline-search-input"])("Enter in %s sounds a search", (id) => {
  document.body.innerHTML = `<input data-testid="${id}"><input id="other">`;
  const [target, other] = document.querySelectorAll("input");
  expect(keySound({ key: "Enter", target })).toBe("scroll");
  expect(keySound({ key: "a", target })).toBeNull();
  expect(keySound({ key: "Enter", target: other })).toBeNull();
});

/** The app's side of the watchers, as state the test can change. */
function mountApp() {
  const app = $state({
    console: true,
    windowActive: true,
    connected: true,
    ctrlInitialSyncComplete: true,
    activeTabId: null as string | null,
    mode: "tandem",
    panels: { chat: false, settings: false } as Record<string, boolean>,
    // biome-ignore lint/suspicious/noExplicitAny: test records carry only the fields read
    annotations: [] as any[],
    // biome-ignore lint/suspicious/noExplicitAny: as above
    activity: [] as any[],
    launcherRunning: true,
    launcherBusy: false,
    sessionCount: null as number | null,
    saving: false,
    lastSaveOk: false,
  });
  let doc = $state.raw<object>({});
  let sounds!: ReturnType<typeof createConsoleSounds>;
  const destroy = $effect.root(() => {
    sounds = createConsoleSounds({
      sync: app,
      ai: app,
      notifications: app,
      save: app,
      isConsole: () => app.console,
      isWindowActive: () => app.windowActive,
      getMode: () => app.mode,
      getOpenPanels: () => ({ ...app.panels }),
      getAnnotationDoc: () => doc,
    });
  });
  flushSync();
  /** Apply a change, let its sound play, and return only what is new. */
  const after = async (change: () => void, wait = 0) => {
    const from = heard().length;
    change();
    flushSync();
    await settle(wait);
    const fresh = heard().slice(from);
    await settle(200);
    return fresh;
  };
  const newDoc = () => {
    doc = {};
  };
  return { app, sounds, after, newDoc, destroy };
}

const suggestion = (id: string, over = {}) => ({
  id,
  author: "claude",
  status: "pending",
  suggestedText: "x",
  timestamp: Date.now() + 1,
  ...over,
});
const notice = (id: string, over = {}) => ({
  id,
  count: 1,
  type: "general-error",
  severity: "info",
  timestamp: Date.now(),
  ...over,
});

describe("events", () => {
  let mounted: ReturnType<typeof mountApp>;
  let focused = true;
  beforeEach(() => {
    focused = true;
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    stopConsoleSounds(); // the fake clock restarts with each test
    consoleSoundSettings.setEnabled(true);
    consoleSoundSettings.setVolume(60);
    mounted = mountApp();
  });
  afterEach(() => {
    mounted.destroy();
    vi.restoreAllMocks();
  });

  it("sounds what the user did only in the window they did it in", async () => {
    const { app, after } = mounted;
    app.annotations = [suggestion("a", { timestamp: 1 })];
    flushSync();
    focused = false;
    expect(await after(() => (app.mode = "solo"))).toEqual([]);
    expect(
      await after(() => (app.annotations = [{ ...app.annotations[0], status: "accepted" }])),
    ).toEqual([]);
    expect(await after(() => (app.annotations = [...app.annotations, suggestion("new")]))).toEqual([
      "message",
    ]);
  });

  it("lets a volume step neither cut a sound off nor put off the red alert", async () => {
    const { app, after, sounds } = mounted;
    await after(() => sounds.playReply("vibes-low-marimba", 60));
    await after(() => consoleSoundSettings.setVolume(40));
    expect(started.at(-1)).toMatchObject({ sound: "chirp", stopped: false });
    await after(() => (app.connected = false), 2_000);
    expect(await after(() => consoleSoundSettings.setVolume(45), 1_000)).toEqual(["red-alert"]);
  });

  it("does not take Claude stopping or starting for the end of a turn", async () => {
    const { app, after } = mounted;
    await after(() => (app.launcherBusy = true));
    expect(await after(() => (app.launcherRunning = false), 2_000)).toEqual([]);
    app.launcherBusy = false;
    expect(await after(() => (app.launcherRunning = true), 2_000)).toEqual([]);
    expect(await after(() => (app.launcherBusy = true))).toEqual(["working"]);
  });

  it("is silent on load, then sounds tabs, mode and displays", async () => {
    const { app, after } = mounted;
    expect(await after(() => (app.activeTabId = "a"))).toEqual([]);
    expect(await after(() => (app.activeTabId = "b"))).toEqual(["tab"]);
    expect(await after(() => (app.mode = "solo"))).toEqual(["toggle"]);
    expect(await after(() => (app.panels.settings = true))).toEqual(["panel-open"]);
    expect(await after(() => (app.panels.settings = false))).toEqual([]);
  });

  it("is silent in another theme and takes a new baseline on return", async () => {
    const { app, after } = mounted;
    app.activeTabId = "a";
    flushSync();
    expect(await after(() => (app.console = false))).toEqual([]);
    expect(await after(() => (app.activeTabId = "b"))).toEqual([]);
    expect(await after(() => (app.console = true))).toEqual([]);
    expect(await after(() => (app.activeTabId = "c"))).toEqual(["tab"]);
  });

  it("sounds a new comment by Claude, not a document's existing ones", async () => {
    const { app, after, newDoc } = mounted;
    expect(await after(() => (app.annotations = [suggestion("old", { timestamp: 1 })]))).toEqual(
      [],
    );
    expect(await after(() => (app.annotations = [...app.annotations, suggestion("new")]))).toEqual([
      "message",
    ]);
    expect(
      await after(
        () => (app.annotations = [...app.annotations, suggestion("mine", { author: "user" })]),
      ),
    ).toEqual([]);
    const written = suggestion("just-before-the-switch", { timestamp: Date.now() });
    await settle(5);
    expect(await after(newDoc)).toEqual([]);
    expect(await after(() => (app.annotations = [written]))).toEqual([]);
  });

  it("sounds the user's decision on a suggestion only", async () => {
    const { app, after } = mounted;
    app.annotations = ["a", "b", "c", "d"].map((id) => suggestion(id, { timestamp: 1 }));
    flushSync();
    const set = (i: number, over: object) => () =>
      (app.annotations = app.annotations.map((a, n) => (n === i ? { ...a, ...over } : a)));
    expect(await after(set(0, { status: "accepted" }))).toEqual(["accept"]);
    expect(await after(set(0, { status: "pending" }))).toEqual([]);
    expect(await after(set(1, { status: "dismissed" }))).toEqual(["dismiss"]);
    expect(await after(set(2, { status: "dismissed", dismissReason: "text-deleted" }))).toEqual([]);
    expect(await after(set(3, { status: "dismissed", resolvedBy: "claude" }))).toEqual([]);
  });

  it("sounds errors, file changes and a finished save", async () => {
    const { app, after } = mounted;
    expect(
      await after(() => (app.activity = [...app.activity, notice("e", { severity: "error" })])),
    ).toEqual(["error"]);
    expect(
      await after(() => (app.activity = app.activity.map((item) => ({ ...item, count: 2 })))),
    ).toEqual(["error"]);
    expect(
      await after(() => (app.activity = [...app.activity, notice("f", { type: "file-reloaded" })])),
    ).toEqual(["warning"]);
    expect(await after(() => (app.activity = [...app.activity, notice("i")]))).toEqual([]);
    expect(
      await after(
        () => (app.activity = [...app.activity, notice("r", { severity: "error", timestamp: 1 })]),
      ),
    ).toEqual([]);
    expect(await after(() => (app.saving = true))).toEqual([]);
    expect(await after(() => Object.assign(app, { saving: false, lastSaveOk: true }))).toEqual([
      "saved",
    ]);
    expect(await after(() => void mounted.sounds.withSavedSound(async () => true)())).toEqual([
      "saved",
    ]);
  });

  it("sounds the unlock while another theme is on", async () => {
    const { app, after } = mounted;
    app.console = false;
    flushSync();
    expect(
      await after(
        () => (app.activity = [...app.activity, notice("u", { type: "theme-unlocked" })]),
      ),
    ).toEqual(["activate"]);
  });

  it("sounds a turn once, and leaves out its end when a reply was heard", async () => {
    const { app, after, sounds } = mounted;
    app.launcherBusy = false;
    flushSync();
    expect(await after(() => (app.launcherBusy = true))).toEqual(["working"]);
    expect(await after(() => (app.launcherBusy = false), 2000)).toEqual(["receive"]);
    expect(await after(() => (app.launcherBusy = true))).toEqual(["working"]);
    // Noted when it arrives: its own sound may be held back, or come later.
    const push = vi.fn();
    expect(await after(() => sounds.withReplyNoted(push)(["reply"]))).toEqual([]);
    expect(push).toHaveBeenCalledWith(["reply"]);
    expect(await after(() => (app.launcherBusy = false), 2000)).toEqual([]);
  });

  it("replies hail an absent user, and respect None", async () => {
    const { app, after, sounds } = mounted;
    app.windowActive = false;
    expect(await after(() => sounds.playReply("vibes-low-marimba", 60))).toEqual(["hail"]);
    expect(await after(() => sounds.playReply("none", 60))).toEqual([]);
  });

  it("hands replies back to the ordinary chime at volume zero", async () => {
    const { after, sounds } = mounted;
    consoleSoundSettings.setVolume(0);
    vi.mocked(fetch).mockClear();
    await after(() => sounds.playReply("marimba-glock", 60));
    const urls = vi.mocked(fetch).mock.calls.map(([url]) => url);
    expect(urls).toContain(clipUrl("marimba_hi"));
  });

  it("raises the red alert once per outage", async () => {
    const { app, after } = mounted;
    expect(await after(() => (app.connected = false), 2000)).toEqual([]);
    expect(await after(() => {}, 1500)).toEqual(["red-alert"]);
    expect(await after(() => {}, 20_000)).toEqual([]);
    expect(await after(() => (app.connected = true), 1000)).toEqual([]);
    expect(await after(() => (app.connected = false), 1000)).toEqual([]);
    expect(await after(() => (app.connected = true), 5000)).toEqual([]);
  });

  it("chimes for a visitor, not for a quiet client coming back", async () => {
    const { app, after } = mounted;
    app.sessionCount = 1;
    flushSync();
    expect(await after(() => (app.sessionCount = 2))).toEqual(["chime"]);
    expect(await after(() => (app.sessionCount = 1))).toEqual([]);
    expect(await after(() => (app.sessionCount = 2), 60_000)).toEqual([]);
  });

  it("a hidden window plays replies only", async () => {
    const { app, after, sounds } = mounted;
    const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    app.activeTabId = "a";
    flushSync();
    app.windowActive = false;
    expect(await after(() => (app.activeTabId = "b"))).toEqual([]);
    expect(await after(() => sounds.playReply("vibes-low-marimba", 60))).toEqual(["hail"]);
    hidden.mockRestore();
  });

  it("never closes the audio context it shares with the reply chimes", async () => {
    const close = vi.spyOn(FakeContext.prototype, "close");
    const { app, after } = mounted;
    await after(() => (app.mode = "solo"));
    app.console = false;
    flushSync();
    mounted.destroy();
    expect(close).not.toHaveBeenCalled();
  });
});

it("App hands both reply dispatchers and Save As to the Console sounds", () => {
  const app = readFileSync("src/client/App.svelte", "utf8");
  expect(app.match(/playChime: consoleSounds\.playReply,/g)).toHaveLength(2);
  expect(app.match(/: consoleSounds\.withReplyNoted\(/g)).toHaveLength(2);
  expect(app).toContain("triggerSaveAs: consoleSounds.withSavedSound(triggerSaveAs)");
});
