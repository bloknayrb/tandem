import { afterEach, expect, it, vi } from "vitest";
import { consoleSounds, setSounds, soundsEnabled } from "../../src/client/shell/console-sounds";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("keeps controls silent when the device blocks preference storage", () => {
  const denied = () => {
    throw new Error("Storage disabled");
  };
  vi.stubGlobal("localStorage", { getItem: denied, setItem: denied });
  expect(soundsEnabled()).toBe(false);
  expect(setSounds(true)).toBe(false);
  expect(soundsEnabled()).toBe(false);
});

it("opens audio only after opt-in and releases it on theme exit", () => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
  });
  const resume = vi.fn(async () => {});
  const close = vi.fn(async () => {});
  vi.stubGlobal(
    "AudioContext",
    class {
      state = "suspended";
      resume = resume;
      close = close;
    },
  );
  const controls = consoleSounds(document.createElement("div"), true);
  try {
    expect(soundsEnabled()).toBe(false);
    expect(resume).not.toHaveBeenCalled();
    expect(setSounds(true)).toBe(true);
    expect(resume).toHaveBeenCalledOnce();
    controls.update(false);
    expect(close).toHaveBeenCalledOnce();
    expect(soundsEnabled()).toBe(true);
    expect(setSounds(false)).toBe(true);
    expect(soundsEnabled()).toBe(false);
  } finally {
    controls.destroy();
  }
  expect(close).toHaveBeenCalledOnce();
});
