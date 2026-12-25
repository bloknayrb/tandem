// @vitest-environment happy-dom

/** Settings → AI Assistant → "Codex": the box always shows what the server is doing. */

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SettingsCodexSection from "../../src/client/components/settings-tabs/SettingsCodexSection.svelte";
import { API_BASE } from "../../src/client/utils/fileUpload";
import { API_CODEX_WAKE } from "../../src/shared/codex/contract";

let get: () => Response | Promise<Response>;
let post: (enabled: boolean) => Response | Promise<Response>;
let posts: unknown[];

const json = (status: number, body: unknown) =>
  ({ ok: status < 300, status, json: async () => body }) as Response;

beforeEach(() => {
  posts = [];
  get = () => json(200, { enabled: true, sessions: 0 });
  post = (enabled) => json(200, { enabled, sessions: 0, persisted: true });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe(`${API_BASE}${API_CODEX_WAKE}`);
      if (init?.method !== "POST") return get();
      const body = JSON.parse(init.body as string);
      posts.push(body);
      return post(body.enabled);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await tick();
  }
}

async function open() {
  const { container } = render(SettingsCodexSection);
  await flush();
  const find = (id: string) => container.querySelector<HTMLElement>(`[data-testid='${id}']`);
  return {
    text: () => (container.textContent ?? "").replace(/\s+/g, " "),
    box: () => find("settings-modal-codex-wake") as HTMLInputElement,
    find,
    async toggle() {
      await fireEvent.click(this.box());
      await flush();
    },
  };
}

describe("SettingsCodexSection", () => {
  it("shows the saved choice and says a wake uses the OpenAI plan", async () => {
    const view = await open();
    expect(view.box().checked).toBe(true);
    expect(view.text()).toContain("uses your OpenAI plan");
  });

  it.each([
    ["an error", () => json(500, {})],
    ["a refusal", () => json(403, { error: "FORBIDDEN" })],
    ["another shape", () => json(200, { enabled: "yes" })],
    ["no answer", () => Promise.reject(new Error("down"))],
  ])("shows nothing, rather than a guess, after %s", async (_name, answer) => {
    get = answer;
    expect((await open()).find("settings-modal-codex")).toBeNull();
  });

  it("saves a change", async () => {
    const view = await open();
    await view.toggle();
    expect(posts).toEqual([{ enabled: false }]);
    expect(view.box().checked).toBe(false);
    expect(view.find("settings-modal-codex-error")).toBeNull();
  });

  it("goes back to what the server says when turning it on was not saved", async () => {
    get = () => json(200, { enabled: false, sessions: 0 });
    post = () => json(500, { enabled: false, sessions: 0, persisted: false });
    const view = await open();
    await view.toggle();
    expect(view.box().checked).toBe(false);
    expect(view.find("settings-modal-codex-error")?.textContent).toBe(
      "Couldn't save this setting.",
    );
  });

  it("says when turning it off holds only for now", async () => {
    post = (enabled) => json(500, { enabled, sessions: 0, persisted: false });
    const view = await open();
    await view.toggle();
    expect(view.box().checked).toBe(false);
    expect(view.find("settings-modal-codex-error")?.textContent).toContain("Changed for now");
  });

  it("puts the box back when the request fails", async () => {
    post = () => Promise.reject(new Error("down"));
    const view = await open();
    await view.toggle();
    expect(view.box().checked).toBe(true);
    expect(view.box().disabled).toBe(false);
  });

  it("says why Codex could not be woken, but not while it is off", async () => {
    get = () => json(200, { enabled: true, sessions: 1, problem: "not-found" });
    const view = await open();
    expect(view.text()).toContain("One Codex session can be woken now.");
    expect(view.find("settings-modal-codex-problem")?.textContent).toContain("couldn't find");
    post = (enabled) => json(200, { enabled, sessions: 1, problem: "not-found", persisted: true });
    await view.toggle();
    expect(view.find("settings-modal-codex-problem")).toBeNull();
  });
});
