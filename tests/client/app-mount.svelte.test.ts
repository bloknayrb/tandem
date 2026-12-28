// @vitest-environment happy-dom

import { writeFileSync } from "node:fs";
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  CTRL_ROOM,
  Y_MAP_ACTIVE_DOCUMENT_ID,
  Y_MAP_ANNOTATIONS,
  Y_MAP_DOCUMENT_META,
  Y_MAP_OPEN_DOCUMENTS,
} from "../../src/shared/constants";
import { withInternal, withMcp } from "../../src/shared/origins";

/**
 * The whole window, `App.svelte`, mounted with no server (the tech-debt plan's
 * step D3). It is the check for moving App's markup and effects into child
 * components and controllers: the window still mounts without an error, with
 * nothing open and with a document open, and still holds the same elements.
 *
 * What it cannot see: happy-dom lays nothing out and applies no stylesheet, so
 * a class whose rule stayed behind in another component's scoped `<style>`
 * looks the same here. Styles are checked in a real browser (the E2E suite).
 *
 * To compare a change with its base, run this file on both with
 * `APP_SKELETON_OUT=<path>` and diff the two files: each holds every element
 * of both states, with its test id and its classes (Svelte's per-component
 * hash classes left out, since they change whenever markup moves).
 */
const net = vi.hoisted(() => ({
  docs: new Map<string, import("yjs").Doc>(),
  fetched: [] as string[],
  /** What `first-run-needed` answers; null = that fetch fails like the rest. */
  firstRun: null as Record<string, unknown> | null,
}));

// The sync provider, without a socket: it reports itself connected and synced,
// and the test writes into the Y.Doc it was handed.
vi.mock("@hocuspocus/provider", async () => {
  const { Awareness } = await import("y-protocols/awareness");
  type Listener = (arg: unknown) => void;
  return {
    HocuspocusProvider: class {
      private listeners = new Map<string, Set<Listener>>();
      synced = false;
      unsyncedChanges = 0;
      awareness: unknown;
      configuration: unknown;
      constructor(config: { name: string; document: import("yjs").Doc }) {
        net.docs.set(config.name, config.document);
        this.awareness = new Awareness(config.document);
        this.configuration = { ...config, websocketProvider: { status: "connected" } };
        queueMicrotask(() => {
          this.emit("status", { status: "connected" });
          this.synced = true;
          this.emit("synced", { state: true });
        });
      }
      private emit(name: string, arg: unknown) {
        for (const fn of this.listeners.get(name) ?? []) fn(arg);
      }
      on(name: string, fn: Listener) {
        if (!this.listeners.has(name)) this.listeners.set(name, new Set());
        this.listeners.get(name)?.add(fn);
      }
      off(name: string, fn: Listener) {
        this.listeners.get(name)?.delete(fn);
      }
      setAwarenessField() {}
      connect() {}
      disconnect() {}
      destroy() {}
    },
  };
});

/** happy-dom has no EventSource; the notify stream opens one at mount. */
class SilentEventSource {
  constructor(public url: string) {}
  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void {}
}

let app: ReturnType<typeof mount> | null = null;
let errors: string[] = [];
const onError = (e: ErrorEvent) => errors.push(String(e.message));
const onRejection = (e: PromiseRejectionEvent) => errors.push(String(e.reason));

async function mountApp(): Promise<HTMLElement> {
  // After the stubs: App's imports read the globals as they load.
  const { default: App } = await import("../../src/client/App.svelte");
  const target = document.createElement("div");
  document.body.appendChild(target);
  app = mount(App, { target });
  flushSync();
  await vi.waitFor(() => expect(net.docs.get(CTRL_ROOM)).toBeDefined());
  return target;
}

const testIds = (root: Element): string[] => [
  ...new Set(
    [...root.querySelectorAll("[data-testid]")].map((n) => n.getAttribute("data-testid") ?? ""),
  ),
];

/**
 * Every element, indented by depth, with all its attributes: classes without
 * Svelte's per-component hash, and the rest sorted by name. Attributes are in,
 * not only the test id and classes, because a move into a child component can
 * as easily drop an `aria-label`, a `tabindex` or an inline width as a class.
 */
function skeleton(root: Element): string {
  const lines: string[] = [];
  const walk = (el: Element, depth: number) => {
    const classes = [...el.classList].filter((c) => !/^svelte-[a-z0-9]+$/.test(c)).sort();
    const attrs = [...el.attributes]
      .filter((a) => a.name !== "class")
      .map((a) => `${a.name}=${JSON.stringify(a.value)}`)
      .sort();
    lines.push(
      `${"  ".repeat(depth)}${el.tagName.toLowerCase()}${classes.map((c) => `.${c}`).join("")}${attrs.length ? ` ${attrs.join(" ")}` : ""}`,
    );
    for (const child of el.children) walk(child, depth + 1);
  };
  walk(root, 0);
  return lines.join("\n");
}

const skeletons: string[] = [];
function record(state: string, root: Element): void {
  skeletons.push(`== ${state}\n${skeleton(root)}`);
  const out = process.env.APP_SKELETON_OUT;
  if (out) writeFileSync(out, `${skeletons.join("\n\n")}\n`);
}

beforeEach(() => {
  // A test that clicks a rail strip saves the new layout; start each from defaults.
  localStorage.clear();
  errors = [];
  net.docs.clear();
  net.fetched.length = 0;
  net.firstRun = null;
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  // Unmounting cancels a transition that is still running, and happy-dom then
  // rejects that animation's `finished` promise with nobody listening.
  const animate = Element.prototype.animate;
  vi.spyOn(Element.prototype, "animate").mockImplementation(function (this: Element, ...args) {
    const animation = animate.apply(this, args);
    animation.finished.catch(() => {});
    return animation;
  });
  vi.stubGlobal("EventSource", SilentEventSource);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      net.fetched.push(url);
      if (url.endsWith("/api/info")) {
        return { ok: true, status: 200, json: async () => ({ generationId: "gen-1" }) };
      }
      if (net.firstRun && url.endsWith("/api/integrations/first-run-needed")) {
        const body = net.firstRun;
        return { ok: true, status: 200, json: async () => body };
      }
      throw new TypeError("fetch failed: this test has no server");
    }),
  );
});

afterEach(async () => {
  if (app) await unmount(app);
  app = null;
  document.body.innerHTML = "";
  window.removeEventListener("error", onError);
  window.removeEventListener("unhandledrejection", onRejection);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("App.svelte mounts whole under happy-dom", () => {
  it("with nothing open: the shell, both rails, chat and the empty state", async () => {
    const target = await mountApp();
    await vi.waitFor(() => expect(testIds(target)).toContain("empty-state-open-file"));

    expect(testIds(target)).toEqual(
      expect.arrayContaining([
        "title-bar",
        "mode-toggle",
        "banner-stack",
        "formatting-bar",
        "left-outline-rail",
        "outline-panel",
        "editor-scroll-container",
        "chat-panel",
        "chat-composer-input",
        "annotation-list-scroll-container",
        "activity-pill",
      ]),
    );
    expect(target.querySelector(".ProseMirror")).toBeNull();
    // The banner stack (`shell/BannerStack.svelte`): every banner's live region
    // is mounted INSIDE the measured element even with nothing showing (#1118,
    // #1431), and the stack sits right after the title bar, because the action
    // that measures it reads its bottom edge.
    const stack = target.querySelector('[data-testid="banner-stack"]');
    expect(stack).not.toBeNull();
    expect(testIds(stack as Element).filter((id) => id !== "banner-stack")).toEqual([
      "pending-update-banner-live",
      "updater-banner-live",
      "connection-banner-live",
      "license-banner-live",
    ]);
    expect(stack?.previousElementSibling?.getAttribute("data-testid")).toBe("title-bar");
    record("nothing open", target);
    expect(errors).toEqual([]);
  });

  it("with the rails the other way round: outline pinned open, comments and chat collapsed", async () => {
    const target = await mountApp();
    await vi.waitFor(() => expect(testIds(target)).toContain("empty-state-open-file"));
    const shell = (side: "left" | "right") =>
      target.querySelector(`.rail-shell-${side}`) as HTMLElement;
    expect(shell("left").classList.contains("collapsed")).toBe(true);
    expect(shell("right").classList.contains("collapsed")).toBe(false);
    expect(testIds(target)).toContain("panel-resize-handle");
    expect(testIds(target)).not.toContain("left-panel-resize-handle");

    (shell("left").querySelector(".peek-strip") as HTMLElement).click();
    (target.querySelector('[data-testid="panel-edge-collapse-right"]') as HTMLElement).click();
    flushSync();

    expect(shell("left").classList.contains("collapsed")).toBe(false);
    expect(shell("right").classList.contains("collapsed")).toBe(true);
    // The drag strip belongs to a pinned rail only, on the editor's side of it.
    expect(shell("left").nextElementSibling?.getAttribute("data-testid")).toBe(
      "left-panel-resize-handle",
    );
    expect(testIds(target)).not.toContain("panel-resize-handle");
    record("rails the other way round", target);
    expect(errors).toEqual([]);
  });

  it("with a document open: its tab, the editor, the outline and a comment card", async () => {
    const target = await mountApp();
    const ctrl = net.docs.get(CTRL_ROOM) as Y.Doc;
    withInternal(ctrl, () => {
      const meta = ctrl.getMap(Y_MAP_DOCUMENT_META);
      meta.set(Y_MAP_OPEN_DOCUMENTS, [
        {
          id: "doc-1",
          filePath: "/tmp/mounted.md",
          fileName: "mounted.md",
          format: "md",
          readOnly: false,
          source: "file",
        },
      ]);
      meta.set(Y_MAP_ACTIVE_DOCUMENT_ID, "doc-1");
    });
    await vi.waitFor(() => expect(net.docs.get("doc-1")).toBeDefined());
    const doc = net.docs.get("doc-1") as Y.Doc;
    withMcp(doc, () => {
      const fragment = doc.getXmlFragment("default");
      const heading = new Y.XmlElement("heading");
      fragment.insert(0, [heading]);
      // biome-ignore lint/suspicious/noExplicitAny: Tiptap's heading level is a number
      heading.setAttribute("level", 2 as any);
      const headingText = new Y.XmlText();
      heading.insert(0, [headingText]);
      headingText.insert(0, "Mounted heading");
      const paragraph = new Y.XmlElement("paragraph");
      fragment.insert(1, [paragraph]);
      const paragraphText = new Y.XmlText();
      paragraph.insert(0, [paragraphText]);
      paragraphText.insert(0, "Text of the mounted document.");
      doc.getMap(Y_MAP_ANNOTATIONS).set("ann-1", {
        id: "ann-1",
        author: "claude",
        type: "comment",
        range: { from: 19, to: 23 },
        content: "A comment",
        status: "pending",
        timestamp: 1_700_000_000_000,
      });
    });

    await vi.waitFor(() => {
      flushSync();
      expect(target.querySelector(".ProseMirror")?.textContent).toContain(
        "Text of the mounted document.",
      );
      expect(testIds(target)).toEqual(
        expect.arrayContaining([
          "tab-doc-1",
          "editor-root",
          "outline-heading-2-0",
          "annotation-card-ann-1",
          "accept-btn-ann-1",
          "status-word-count",
        ]),
      );
    });
    expect(testIds(target)).not.toContain("empty-state-open-file");
    record("one document open", target);
    expect(errors).toEqual([]);
  });

  /**
   * Real keys on the mounted window: what each app-level shortcut is WIRED to.
   * The shortcut table's own test (`app-shortcut-dispatch.svelte.test.ts`) runs
   * against stand-ins, so it cannot see `App.svelte` handing "toggle the left
   * rail" the right rail's function, or bumping the wrong counter.
   */
  it("real keys reach the state they are wired to", async () => {
    const target = await mountApp();
    await vi.waitFor(() => expect(testIds(target)).toContain("empty-state-open-file"));
    const key = async (init: KeyboardEventInit) => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
      );
      flushSync();
      await new Promise((r) => setTimeout(r, 20));
      flushSync();
    };
    const ids = () => testIds(document.body);
    const shell = (side: "left" | "right") =>
      document.querySelector(`.rail-shell-${side}`) as HTMLElement;

    // Help: on, then off.
    await key({ key: "?" });
    expect(ids()).toContain("help-modal");
    await key({ key: "?" });
    expect(ids()).not.toContain("help-modal");

    // Each rail's key moves that rail and not the other. Relative to how the
    // rails start, which an earlier test's saved layout can change.
    const collapsed = (side: "left" | "right") => shell(side).classList.contains("collapsed");
    const start = { left: collapsed("left"), right: collapsed("right") };
    const leftKey = { code: "ArrowLeft", key: "ArrowLeft", altKey: true, shiftKey: true };
    const rightKey = { code: "ArrowRight", key: "ArrowRight", altKey: true, shiftKey: true };
    await key(leftKey);
    expect({ left: collapsed("left"), right: collapsed("right") }).toEqual({
      left: !start.left,
      right: start.right,
    });
    await key(rightKey);
    expect({ left: collapsed("left"), right: collapsed("right") }).toEqual({
      left: !start.left,
      right: !start.right,
    });

    // Find with the left rail open goes to the outline's search, not the bar.
    if (collapsed("left")) await key(leftKey);
    await key({ code: "KeyF", key: "f", ctrlKey: true });
    expect(ids()).not.toContain("find-replace-bar");
    expect(document.activeElement?.closest(".rail-shell-left")).not.toBeNull();
    // With the rail closed it opens the bar.
    await key(leftKey);
    expect(collapsed("left")).toBe(true);
    await key({ code: "KeyF", key: "f", ctrlKey: true });
    expect(ids()).toContain("find-replace-bar");

    // The new-tab menu, the palette, Settings.
    const openFile = () => document.querySelector('[data-testid="open-file-btn"]');
    expect(openFile()?.getAttribute("aria-expanded")).toBe("false");
    await key({ code: "KeyT", key: "t", ctrlKey: true });
    expect(openFile()?.getAttribute("aria-expanded")).toBe("true");
    await key({ code: "KeyP", key: "P", ctrlKey: true, shiftKey: true });
    expect(ids()).toContain("command-palette");
    await key({ code: "KeyP", key: "P", ctrlKey: true, shiftKey: true });
    expect(ids()).not.toContain("command-palette");
    await key({ code: "Comma", key: ",", ctrlKey: true });
    expect(ids()).toContain("settings-modal");
    expect(errors).toEqual([]);
  });

  /**
   * The dialogs are mounted by `shell/AppDialogs.svelte` (tech-debt step D3.9),
   * which holds no state: App owns each open flag and the child closes it
   * through a callback. This drives each dialog's OWN close (Escape, or its
   * button) rather than App's toggle key, then opens it again: a close that
   * reached the wrong flag, or none, leaves the dialog up or unable to reopen.
   */
  it("each dialog's own close reaches App's flag, and it opens again", async () => {
    const target = await mountApp();
    await vi.waitFor(() => expect(testIds(target)).toContain("empty-state-open-file"));
    const settle = async () => {
      flushSync();
      await new Promise((r) => setTimeout(r, 20));
      flushSync();
    };
    const key = async (init: KeyboardEventInit) => {
      (document.activeElement ?? document.body).dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
      );
      await settle();
    };
    const ids = () => testIds(document.body);
    const click = async (id: string) => {
      const el = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      expect(el, id).not.toBeNull();
      el?.click();
      await settle();
    };

    for (const [id, open] of [
      ["help-modal", { key: "?" }],
      ["command-palette", { code: "KeyP", key: "P", ctrlKey: true, shiftKey: true }],
      ["settings-modal", { code: "Comma", key: ",", ctrlKey: true }],
    ] as const) {
      await key(open);
      expect(ids(), `${id} opens`).toContain(id);
      await key({ key: "Escape", code: "Escape" });
      expect(ids(), `${id} closes on Escape`).not.toContain(id);
      // Only this dialog closed: no other one is up.
      for (const other of ["help-modal", "command-palette", "settings-modal", "file-open-dialog"]) {
        expect(ids(), `${other} after closing ${id}`).not.toContain(other);
      }
      await key(open);
      expect(ids(), `${id} opens again`).toContain(id);
      await key({ key: "Escape", code: "Escape" });
      expect(ids(), `${id} closes again`).not.toContain(id);
    }

    // The file-open dialog: opened by the empty state, closed by its own Escape.
    await click("empty-state-open-file");
    expect(ids()).toContain("file-open-dialog");
    await key({ key: "Escape", code: "Escape" });
    expect(ids()).not.toContain("file-open-dialog");
    await click("empty-state-open-file");
    expect(ids()).toContain("file-open-dialog");
    await key({ key: "Escape", code: "Escape" });
    expect(ids()).not.toContain("file-open-dialog");

    // The activity tray's pill toggles App's flag both ways.
    const pill = () => document.querySelector('[data-testid="activity-pill"]');
    const before = pill()?.getAttribute("aria-expanded");
    await click("activity-pill");
    expect(pill()?.getAttribute("aria-expanded")).not.toBe(before);
    await click("activity-pill");
    expect(pill()?.getAttribute("aria-expanded")).toBe(before);
    expect(errors).toEqual([]);
  });

  /**
   * The setup wizard's lifecycle lives in `hooks/useWizardLifecycle.svelte.ts`
   * (its rules are unit-tested in `wizard-lifecycle.svelte.test.ts`). This is
   * the one test that mounts it inside the real window: a first run opens the
   * wizard, its close button unmounts it and it stays shut, the reopen event
   * brings it back, and it never stands over an open Settings.
   */
  it("a first run opens the setup wizard, which closes, stays shut and reopens on request", async () => {
    net.firstRun = { needed: true, serverVersion: "9.9.9", launchId: "launch-1" };
    await mountApp();
    const ids = () => testIds(document.body);
    await vi.waitFor(() => expect(ids()).toContain("integration-wizard"));

    (document.querySelector('[data-testid="integration-wizard-close"]') as HTMLElement).click();
    flushSync();
    await vi.waitFor(() => expect(ids()).not.toContain("integration-wizard"));
    await new Promise((r) => setTimeout(r, 50));
    flushSync();
    expect(ids()).not.toContain("integration-wizard");
    expect(localStorage.getItem("tandem:wizard-dismissed")).toBe("9.9.9");

    // Settings open, then the reopen event: the wizard comes back and Settings goes.
    (
      window as unknown as { __tandemTest: { openSettingsModal: () => void } }
    ).__tandemTest.openSettingsModal();
    flushSync();
    await vi.waitFor(() => expect(ids()).toContain("settings-modal"));
    window.dispatchEvent(new CustomEvent("tandem:open-integration-wizard"));
    flushSync();
    await vi.waitFor(() => expect(ids()).toContain("integration-wizard"));
    await vi.waitFor(() => expect(ids()).not.toContain("settings-modal"));
    expect(errors).toEqual([]);
  });

  it("fetches only from this computer or its own origin, never a real server", async () => {
    await mountApp();
    await vi.waitFor(() => expect(net.fetched.length).toBeGreaterThan(0));
    // A wrong address would show here: the test must never reach a real server.
    for (const url of net.fetched) {
      expect(url.startsWith("http://127.0.0.1:") || url.startsWith("/"), url).toBe(true);
    }
  });
});
