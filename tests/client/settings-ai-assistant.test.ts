// @vitest-environment happy-dom

/**
 * Settings → AI Assistant inside the dialog: the order of its sections, what a
 * section says when it was asked for but can't be shown yet, and what happens
 * to a Claude folder that was typed but not saved.
 */

import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SettingsModal from "../../src/client/components/SettingsModal.svelte";
import { loadSettings } from "../../src/client/hooks/useTandemSettings";
import { type SettingsSectionId, sectionHeadingId } from "../../src/client/settings/destinations";
import { API_ACP_MANAGED_AGENT, API_ACP_STATUS } from "../../src/shared/acp/contract";
import { API_LAUNCHER_WORKING_DIRECTORY } from "../../src/shared/api-paths";
import { installLocalStorageStub } from "../helpers/local-storage-stub.js";

const SAVED = "/home/me/project";

/** What each route answers. A missing answer never arrives. */
let integrations: (() => Response) | null;
let agent: (() => Response) | null;
let save: (folder: string | null) => Promise<Response>;
let posts: string[];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const withClaude = () => json({ integrations: [{ kind: "claude-code", workingDirectory: SAVED }] });
const runs = (managedAgent: string) => () =>
  json({
    enabled: true,
    managedAgent,
    state: "stopped",
    startMode: "auto",
    lastError: null,
    lastErrorDetail: null,
  });

beforeEach(() => {
  installLocalStorageStub();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  integrations = withClaude;
  agent = runs("claude");
  save = async (folder) => json({ ok: true, workingDirectory: folder });
  posts = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") posts.push(url);
      if (url.endsWith("/api/integrations") && integrations) return Promise.resolve(integrations());
      if (url.endsWith(API_ACP_STATUS) && agent) return Promise.resolve(agent());
      if (url.endsWith(API_LAUNCHER_WORKING_DIRECTORY)) {
        return save(JSON.parse(String(init?.body)).workingDirectory);
      }
      return new Promise(() => {});
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount(section?: SettingsSectionId) {
  const onClose = vi.fn();
  const notify = vi.fn();
  const view = render(SettingsModal, {
    props: {
      open: true,
      onClose,
      notify,
      settings: loadSettings(),
      onUpdate: vi.fn(),
      initialTabId: "claude-code",
      initialSectionId: section,
    },
  });
  const find = <T extends HTMLElement = HTMLElement>(id: string) =>
    view.container.querySelector<T>(`[data-testid='${id}']`);
  const get = <T extends HTMLElement = HTMLElement>(id: string) => {
    const el = find<T>(id);
    if (!el) throw new Error(`no ${id}`);
    return el;
  };
  const section_ = (id: SettingsSectionId) =>
    view.container.querySelector<HTMLElement>(`[data-settings-section='${id}']`);
  const page = () =>
    view.container.querySelector<HTMLElement>("[data-settings-page-name]")?.textContent?.trim();
  return { ...view, onClose, notify, find, get, section: section_, page };
}

const focusedId = () => document.activeElement?.id;
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

it("puts the choices before the settings that depend on them", async () => {
  agent = runs("opencode");
  const { container } = mount();
  await waitFor(() =>
    expect(
      [...container.querySelectorAll<HTMLElement>("[data-settings-section]")].map(
        (el) => el.dataset.settingsSection,
      ),
    ).toEqual([
      "connect-app",
      "managed-agent",
      "opencode-startup",
      "tandem-claude",
      "claude-folder",
      "selection-delay",
      "real-time-updates",
    ]),
  );
});

it("offers the chat choice first, and the Claude sections once they are there", async () => {
  const { section, find } = mount();
  const first = section("connect-app") as HTMLElement;
  expect(first.querySelector("[data-testid='settings-link-chat-answerer']")).not.toBeNull();
  expect(first.querySelector("[data-testid='settings-link-tandem-claude']")).toBeNull();
  await waitFor(() => expect(find("settings-link-tandem-claude")).not.toBeNull());
  for (const id of ["tandem-claude", "claude-folder", "real-time-updates"]) {
    expect(first.querySelector(`[data-testid='settings-link-${id}']`), id).not.toBeNull();
  }
});

describe("a section asked for before it can be shown", () => {
  const CLAUDE_ONLY = ["tandem-claude", "claude-folder", "real-time-updates"] as const;

  it.each(CLAUDE_ONLY)("%s: checking, then the control, under one heading", async (id) => {
    let answer!: (r: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    const inner = vi.mocked(fetch).getMockImplementation() as typeof fetch;
    vi.mocked(fetch).mockImplementation((url, init) =>
      String(url).endsWith("/api/integrations") ? pending : inner(url, init),
    );
    const { section } = mount(id);
    await waitFor(() => expect(focusedId()).toBe(sectionHeadingId(id)));
    const heading = document.activeElement;
    expect(section(id)?.textContent).toContain("Checking whether Claude Code is set up");

    answer(withClaude());
    await waitFor(() => expect(section(id)?.textContent).not.toContain("Checking whether"));
    expect(document.activeElement).toBe(heading);
    expect(section(id)?.querySelector("input, button, code")).not.toBeNull();
  });

  it.each(CLAUDE_ONLY)("%s: links to setup, or says the read failed", async (id) => {
    integrations = () => json({ integrations: [] });
    const first = mount(id);
    await waitFor(() => expect(first.section(id)?.textContent).toContain("isn't set up yet"));
    expect(
      first.section(id)?.querySelector("[data-testid='settings-link-connect-app']"),
    ).not.toBeNull();
    first.unmount();

    integrations = () => json({}, 500);
    const second = mount(id);
    await waitFor(() => expect(second.section(id)?.textContent).toContain("couldn't read this"));
  });

  it("OpenCode startup: says what to choose, and chooses nothing", async () => {
    const { section } = mount("opencode-startup");
    await waitFor(() =>
      expect(section("opencode-startup")?.textContent).toContain(
        "Choose OpenCode under Assistant Tandem runs to use these settings.",
      ),
    );
    expect(focusedId()).toBe(sectionHeadingId("opencode-startup"));
    expect(posts).toEqual([]);
  });

  it("OpenCode startup: does not guess when the read fails", async () => {
    agent = () => json({}, 500);
    const { section } = mount("opencode-startup");
    await waitFor(() =>
      expect(section("opencode-startup")?.textContent).toContain("doesn't know which assistant"),
    );
    expect(section("opencode-startup")?.textContent).not.toContain("Choose OpenCode");
  });
});

describe("which assistant Tandem runs", () => {
  const checked = (get: (id: string) => HTMLElement) =>
    ["claude", "opencode"].filter(
      (kind) => get(`managed-agent-option-${kind}`).getAttribute("aria-checked") === "true",
    );

  it("claims neither until the server has said", async () => {
    agent = null;
    const { get, section } = mount();
    await settle();
    expect(checked(get)).toEqual([]);
    expect(section("managed-agent")?.textContent).toContain("Checking which assistant");
  });

  it("claims neither when the read failed, and says why", async () => {
    agent = () => json({}, 500);
    const { get, find } = mount();
    await waitFor(() => expect(find("settings-managed-agent-error")).not.toBeNull());
    expect(checked(get)).toEqual([]);
  });

  it("shows the server's answer", async () => {
    const { get, section } = mount();
    await waitFor(() => expect(checked(get)).toEqual(["claude"]));
    expect(section("managed-agent")?.textContent).not.toContain("Checking which assistant");
    expect(posts.filter((url) => url.endsWith(API_ACP_MANAGED_AGENT))).toEqual([]);
  });

  it("moves focus with the arrow keys and switches nothing", async () => {
    const { get } = mount();
    await waitFor(() => expect(checked(get)).toEqual(["claude"]));
    const claude = get("managed-agent-option-claude");
    const opencode = get("managed-agent-option-opencode");
    expect([claude.tabIndex, opencode.tabIndex]).toEqual([0, -1]);
    claude.focus();
    await fireEvent.keyDown(claude, { key: "ArrowRight" });
    expect(document.activeElement).toBe(opencode);
    expect(opencode.tabIndex).toBe(0);
    expect(checked(get)).toEqual(["claude"]);
    expect(posts.filter((url) => url.endsWith(API_ACP_MANAGED_AGENT))).toEqual([]);
  });
});

describe("a Claude folder that isn't saved", () => {
  const INPUT = "settings-modal-working-directory-input";
  const PROMPT = "settings-modal-working-directory-leave";
  const KEEP = "settings-modal-working-directory-keep";
  const DISCARD = "settings-modal-working-directory-discard";

  async function typed(text = "/home/me/other") {
    const view = mount();
    await waitFor(() => expect(view.find(INPUT)).not.toBeNull());
    const input = view.get<HTMLInputElement>(INPUT);
    await fireEvent.input(input, { target: { value: text } });
    const leave = () => fireEvent.click(view.get("settings-modal-tab-editor"));
    const submit = () => {
      input.closest("form")?.requestSubmit();
      return tick();
    };
    return { ...view, input, leave, submit };
  }

  it("asks before another page, and Keep editing goes back to the field", async () => {
    const { leave, page, get, find, input } = await typed();
    await leave();
    await waitFor(() => expect(document.activeElement).toBe(get(KEEP)));
    expect(page()).toBe("AI Assistant");
    const prompt = get(PROMPT);
    expect(prompt.getAttribute("role")).toBe("group");
    expect(prompt.getAttribute("aria-labelledby")).toBeTruthy();

    await fireEvent.click(get(KEEP));
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(find(PROMPT)).toBeNull();
    expect(input.value).toBe("/home/me/other");
  });

  it("Discard and continue goes to the page, with focus on its name", async () => {
    const { leave, page, get, container } = await typed();
    await leave();
    await waitFor(() => get(DISCARD));
    await fireEvent.click(get(DISCARD));
    await waitFor(() => expect(page()).toBe("Editor"));
    expect(document.activeElement).toBe(container.querySelector("[data-settings-page-name]"));
    expect(posts).toEqual([]);
  });

  it("carries a link's section through the question", async () => {
    const { get, page } = await typed();
    await fireEvent.click(get("settings-link-chat-answerer"));
    await waitFor(() => get(DISCARD));
    await fireEvent.click(get(DISCARD));
    await waitFor(() => expect(page()).toBe("Models & chat"));
    await waitFor(() => expect(focusedId()).toBe(sectionHeadingId("chat-answerer")));
  });

  it("does not ask for spaces, for no change, or for a jump within the page", async () => {
    const same = await typed(`  ${SAVED} `);
    await same.leave();
    await waitFor(() => expect(same.page()).toBe("Editor"));
    same.unmount();

    const { get, find } = await typed();
    await fireEvent.click(get("settings-link-real-time-updates"));
    await waitFor(() => expect(focusedId()).toBe(sectionHeadingId("real-time-updates")));
    expect(find(PROMPT)).toBeNull();
  });

  it("asks before the setup wizard, which would close Settings", async () => {
    const opened = vi.fn();
    window.addEventListener("tandem:open-integration-wizard", opened);
    try {
      const { get } = await typed();
      await fireEvent.click(get("settings-modal-open-integration-wizard"));
      await waitFor(() => get(DISCARD));
      expect(opened).not.toHaveBeenCalled();
      await fireEvent.click(get(DISCARD));
      expect(opened).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener("tandem:open-integration-wizard", opened);
    }
  });

  it("never holds up closing Settings", async () => {
    const { leave, get, onClose } = await typed();
    await leave();
    await waitFor(() => get(KEEP));
    await fireEvent.click(get("settings-modal-close-btn"));
    expect(onClose).toHaveBeenCalledOnce();
  });

  describe("while it is being saved", () => {
    let answer: (r: Response) => void;
    beforeEach(() => {
      save = () =>
        new Promise((resolve) => {
          answer = resolve;
        });
    });

    it("waits, offers only Keep editing, and moves once it is saved", async () => {
      const { leave, submit, page, find, get, input, container } = await typed();
      input.focus();
      await submit();
      expect(input.readOnly).toBe(true);
      expect(input.disabled).toBe(false);
      expect(document.activeElement).toBe(input);
      expect(
        container.querySelector("[data-settings-section='claude-folder']")?.textContent,
      ).toContain("Saving…");

      await leave();
      await waitFor(() => expect(document.activeElement).toBe(get(KEEP)));
      expect(find(DISCARD)).toBeNull();
      expect(page()).toBe("AI Assistant");

      answer(json({ ok: true, workingDirectory: "/home/me/other" }));
      await waitFor(() => expect(page()).toBe("Editor"));
    });

    it("stays when the save fails, keeping what was typed", async () => {
      const { leave, submit, page, find, input } = await typed("/elsewhere");
      await submit();
      await leave();
      answer(json({ code: "PATH_REJECTED" }, 400));
      await waitFor(() => expect(find(PROMPT)).toBeNull());
      expect(page()).toBe("AI Assistant");
      expect(input.value).toBe("/elsewhere");
      await waitFor(() => expect(document.activeElement).toBe(input));

      // Still unsaved, so leaving asks again.
      await leave();
      await waitFor(() => expect(find(DISCARD)).not.toBeNull());
    });

    it("reports a save that fails after Settings has closed", async () => {
      const { submit, notify, unmount } = await typed("/elsewhere");
      await submit();
      unmount();
      answer(json({ code: "PATH_REJECTED" }, 400));
      await waitFor(() =>
        expect(notify).toHaveBeenCalledWith(
          "error",
          "Claude's working folder must be inside your home folder.",
        ),
      );
    });

    it("Keep editing cancels the move, not the save", async () => {
      const { leave, submit, page, get, input } = await typed();
      await submit();
      await leave();
      await waitFor(() => get(KEEP));
      await fireEvent.click(get(KEEP));
      answer(json({ ok: true, workingDirectory: "/home/me/other" }));
      await waitFor(() => expect(input.readOnly).toBe(false));
      expect(page()).toBe("AI Assistant");
    });
  });

  it("shows the path the server settled on, and then has nothing to ask", async () => {
    save = async () => json({ ok: true, workingDirectory: "/home/me/other/real" });
    const { submit, input, leave, page } = await typed();
    await submit();
    await waitFor(() => expect(input.value).toBe("/home/me/other/real"));
    await leave();
    await waitFor(() => expect(page()).toBe("Editor"));
  });
});
