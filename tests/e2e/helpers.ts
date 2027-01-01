import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, type Locator, type Page } from "@playwright/test";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { isDeepStrictEqual } from "util";
import { E2E_APP_DATA_DIR } from "../../scripts/e2e-paths.js";
import { E2E_MCP_PORT, E2E_VITE_PORT } from "../../scripts/test-ports.js";
import { contentHash, docHash } from "../../src/server/annotations/doc-hash.js";
import { API_CHAT } from "../../src/shared/api-paths.js";
import {
  API_MODELS,
  API_MODELS_CHAT_ANSWERER,
  API_MODELS_LOCAL_SETTINGS,
  MODELS_SCHEMA_VERSION,
  type ModelsFile,
  type ModelsGetResponse,
} from "../../src/shared/models/contract.js";
import type { ToolResponse } from "../../src/shared/types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** This suite's own backend (#1492). The perf harness reuses `McpTestClient` against ITS pair by passing a url — see the constructor. */
const MCP_URL = `http://127.0.0.1:${E2E_MCP_PORT}/mcp`;

/**
 * Annotation dir used by the E2E test server. Used to clean up orphaned
 * envelopes in cleanupFixtureDir so the rename-recovery feature (#313) doesn't
 * mistake a deleted fixture path as a rename signal for the next test's
 * identical fixture.
 *
 * Imports the shared constant rather than re-spelling the literal: a second
 * copy that drifts sends `cleanupFixtureDir` at the wrong directory, and the
 * failure mode is the orphaned-envelope cascade `scripts/e2e-server.mjs`
 * documents — "expected 1 annotation card, received N" across the whole suite.
 *
 * **Deliberately does not consult `process.env.TANDEM_APP_DATA_DIR`**, which it
 * used to. `playwright.config.ts` sets that var inside `webServer.env` — the
 * server child's environment — and never on the runner's `process.env`, so in
 * this process it only ever holds a developer's own ambient export. Reading it
 * therefore had no reachable correct case and one wrong one: cleanup aimed at
 * the developer's dir while the server wrote envelopes here, silently no-oping
 * against the directory that matters and re-creating the very cascade above.
 */
const E2E_ANNOTATIONS_DIR = path.join(E2E_APP_DATA_DIR, "annotations");

/**
 * Create a one-file fixture dir whose document already holds two imported
 * notes from "Reviewer1", by writing the stored annotation file before the
 * document is first opened. Nothing in the app imports comments today, but
 * stored files hold such records and the promote flow must keep working.
 * Clean up with `cleanupFixtureDir`.
 */
export function createImportedNotesFixture(): { dir: string; filePath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-e2e-"));
  const filePath = path.join(dir, "reviewed.md");
  // Plain paragraphs: the flat text the offsets index is the file's lines.
  const lines = ["The first reviewed sentence.", "The second reviewed sentence."];
  const flat = lines.join("\n");
  fs.writeFileSync(filePath, `${lines.join("\n\n")}\n`);
  const annotations = ["first", "second"].map((word, i) => ({
    id: `import-e2e-${i + 1}`,
    author: "import",
    type: "note",
    audience: "private",
    range: { from: flat.indexOf(word), to: flat.indexOf(word) + word.length },
    textSnapshot: word,
    content: `Please revisit "${word}".`,
    status: "pending",
    timestamp: 1_700_000_000_000 + i,
    rev: 1,
    importSource: { author: "Reviewer1", file: "review.docx", commentId: String(i + 1) },
  }));
  fs.mkdirSync(E2E_ANNOTATIONS_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(E2E_ANNOTATIONS_DIR, `${docHash(filePath)}.json`),
    JSON.stringify({
      schemaVersion: 1,
      docHash: docHash(filePath),
      meta: { filePath, lastUpdated: Date.now(), contentHash: contentHash(flat) },
      annotations,
      tombstones: [],
      replies: [],
    }),
  );
  return { dir, filePath };
}

/**
 * The one `X-Tandem-Client-Id` every E2E MCP client sends (#2358, ADR-054;
 * ownership design §12). With ownership on, each MCP connection that carries
 * no identity header is its own owner record, so a document one spec opened
 * would refuse the next spec's client (`NOT_DOC_OWNER`). One fixed id makes
 * every spec's client the same `bridge:` record — one session, as a real
 * bridge's reconnects are. A server with ownership off ignores the header.
 * Pinned by `tests/scripts/ownership-flag-on-wiring.test.ts`.
 */
export const E2E_TANDEM_CLIENT_ID = "e2e00000-0000-4000-8000-000000000001";

/**
 * MCP test client using the SDK's built-in Client + StreamableHTTPClientTransport.
 */
export class McpTestClient {
  private client: Client;
  private connected = false;
  private readonly mcpUrl: string;

  private readonly claudeSessionId: string | undefined;

  /**
   * Defaults to the E2E backend; the perf harness passes its own pair's url.
   * `claudeSessionId` makes the client present as a Claude Code session (an
   * `X-Claude-Session-Id`, whose record outranks the shared bridge id's), so
   * the owner mark shows "terminal" rather than the bridge's "other app".
   * `clientName` is what the client says it is: only a `claude…` name has its
   * work labelled Claude, and the default reads "Assistant" (#2455).
   */
  constructor(
    mcpUrl: string = MCP_URL,
    opts: { claudeSessionId?: string; clientName?: string } = {},
  ) {
    this.mcpUrl = mcpUrl;
    this.client = new Client({ name: opts.clientName ?? "tandem-e2e-test", version: "1.0.0" });
    this.claudeSessionId = opts.claudeSessionId;
  }

  async connect(retries = 5, delayMs = 1000): Promise<void> {
    const claude: Record<string, string> = this.claudeSessionId
      ? { "X-Claude-Session-Id": this.claudeSessionId }
      : {};
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const transport = new StreamableHTTPClientTransport(new URL(this.mcpUrl), {
          requestInit: { headers: { "X-Tandem-Client-Id": E2E_TANDEM_CLIENT_ID, ...claude } },
        });
        await this.client.connect(transport);
        this.connected = true;
        return;
      } catch (err) {
        if (attempt === retries) throw err;
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const parsed = await this.callToolEnvelope(name, args);
    // Every refusal throws, whichever way the tool reports it: a tool with no
    // outputSchema returns its `mcpError` envelope with `isError` unset, so a
    // refused setup write (a flag-on NOT_DOC_OWNER, say) fails the spec
    // instead of letting it carry on (#2358 flip-blocker row, the plan's gate
    // (b)).
    if (isErrorEnvelopeText(parsed)) {
      throw new Error(`MCP tool "${name}" failed: ${parsed.code}: ${parsed.message}`);
    }
    return parsed;
  }

  /**
   * As `callTool`, but a tool's `mcpError` envelope is returned rather than
   * thrown, for a caller that acts on the refusal itself (a `RANGE_MOVED`
   * retry, a `NOT_FOUND` it tolerates). That holds whether the tool reports
   * the envelope with `isError` set (`withStructuredErrors`, the tools with an
   * outputSchema) or unset (the rest). An `isError` result whose text is not
   * such an envelope still throws.
   */
  async callToolEnvelope(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    if (!this.connected) throw new Error("Not connected — call connect() first");
    const result = await this.client.callTool({ name, arguments: args });
    const content = result.content as Array<{ type: string; text?: string }>;
    const text = content?.find((c) => c.type === "text")?.text;
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = text;
    }
    if (result.isError) {
      if (isErrorEnvelopeText(parsed)) return parsed;
      throw new Error(`MCP tool "${name}" failed: ${text ?? "unknown error"}`);
    }
    return text ? parsed : result;
  }

  async close(): Promise<void> {
    if (this.connected) {
      await this.client.close();
      this.connected = false;
    }
  }
}

/** Tandem's `mcpError` JSON envelope: `{ error: true, code, message, ... }`. */
function isErrorEnvelopeText(
  value: unknown,
): value is { error: true; code: string; message: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { error?: unknown }).error === true &&
    typeof (value as { code?: unknown }).code === "string"
  );
}

/** Create a temp directory and copy fixture files into it. */
export function createFixtureDir(...fixtureNames: string[]): string {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-e2e-"));
  const fixturesDir = path.join(__dirname, "fixtures");
  for (const name of fixtureNames) {
    fs.copyFileSync(path.join(fixturesDir, name), path.join(tmpDir, name));
  }
  return tmpDir;
}

/**
 * Clean up a temp directory AND its orphaned annotation envelopes.
 *
 * The rename-recovery feature (#313) re-associates an orphaned annotation
 * envelope to a new file when: (a) the new file's content hash matches the
 * old envelope's stored hash, and (b) the old file path no longer exists. In
 * E2E tests, all tests share the same fixture content (`sample.md`), so after
 * the fixture dir is deleted the old path "vanishes" and the next test's fresh
 * fixture (identical content → same hash) satisfies both conditions — causing
 * stale annotations from a previous test to appear unexpectedly.
 *
 * Fix: delete the annotation envelopes for files in `dir` BEFORE removing the
 * dir itself, so recovery never sees the orphaned envelope.
 */
export function cleanupFixtureDir(dir: string): void {
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const abs = path.join(dir, entry.name);
      try {
        fs.rmSync(path.join(E2E_ANNOTATIONS_DIR, `${docHash(abs)}.json`), { force: true });
      } catch {
        /* best effort */
      }
    }
  } catch {
    /* best effort */
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best effort
  }
}

/**
 * Reveal the chat composer.
 *
 * `ChatPanel` is always mounted (CSS display toggle, so local state survives
 * panel switches), which means "not visible" here is a layout state, not an
 * unmounted component — hence checking visibility rather than presence, and
 * toggling only when it is actually hidden.
 */
export async function openChat(page: Page): Promise<void> {
  const composer = page.locator("[data-testid='chat-composer-input']");
  if (await composer.isVisible()) return;
  const rail = page.locator("[data-testid='titlebar-toggle-right']");
  if ((await rail.count()) > 0) await rail.click();
  const tab = page.locator("[data-testid='chat-tab']");
  if ((await tab.count()) > 0) await tab.click();
  await expect(composer).toBeVisible({ timeout: 10_000 });
}

/**
 * Switch the side panel to the Annotations tab and expand the filter bar.
 *
 * The SidePanel (which holds annotation cards) is always mounted and hidden
 * with `display: none` behind whichever rail tab is not selected, so a spec
 * that starts on Chat sees its cards as hidden rather than absent.
 *
 * **When the tab switch actually matters.** Most specs already open on
 * Annotations, so the click is a no-op; it is load-bearing only for a spec
 * that seeds a PARTIAL settings blob omitting `primaryTab`, which opens on
 * Chat instead (the why is commented at that field in
 * `src/client/hooks/useTandemSettings.ts`). The filter-bar expansion below is
 * unconditional, and is why specs that never touch settings still need this
 * helper.
 *
 * **Silent-failure warning**: because the cards are still mounted when
 * hidden, `locator(...).count()` will return a non-zero value even without
 * this helper. Tests that assert on `count` instead of `toBeVisible` will
 * pass misleadingly. Prefer `toBeVisible` for annotation-card assertions,
 * or call this helper regardless.
 *
 * The `count() === 0` bail below was written for a "three-panel layout mode"
 * that no longer exists — `grep -rn three-panel src/client/` finds only a
 * `PanelSlot` doc comment and the v1→v2 settings migration reading a legacy
 * value. It is kept as a cheap guard, but note what it does NOT cover: a
 * collapsed right rail, where `annotations-tab` IS in the DOM (so `count()` is
 * non-zero) but is not clickable, and the click below would hang rather than
 * bail.
 */
export async function switchToAnnotationsTab(page: Page): Promise<void> {
  const tab = page.locator("[data-testid='annotations-tab']");
  // In three-panel mode the tab button does not exist — bail silently.
  if ((await tab.count()) === 0) return;
  await tab.click();
  // The display toggle is synchronous CSS; no wait needed, but we return
  // control to the caller only after the click has resolved.

  // FilterBar defaults to collapsed since feat(panels): collapsible filter bar
  // (PR #578). Expand it so callers can immediately interact with filter controls.
  const toggle = page.locator("[data-testid='filter-bar-toggle']");
  if ((await toggle.count()) > 0) {
    await toggle.click();
  }
}

/**
 * Select a locator's text and wait until the selection actually took.
 *
 * `locator.selectText()` is a one-shot `createRange()` + `addRange()`.
 * ProseMirror runs its own DOM-selection observer and re-asserts its internal
 * selection onto the DOM, so a programmatic range that lands in the wrong moment
 * is silently clobbered: the selection comes back COLLAPSED, no `selectionUpdate`
 * fires, and the selection popup therefore never appears — and never will, because
 * nothing in the client retries. It does not need to: a real pointer drag or
 * shift+arrow selection emits genuine selectionchange events, so only a
 * programmatic one can lose this race.
 *
 * Measured on master before this helper existed: roughly one failure per 28-test
 * run of `toolbar-redesign.spec.ts`, roaming across whichever test happened to
 * lose. Diagnosis: on a passing run the selectionchange log reads
 * `COLLAPSED(click), range:N, range:N`; on a failing one the same slot reads
 * `COLLAPSED(click), COLLAPSED`. The editor is healthy at that point — focused,
 * contenteditable, correct paragraph count and text — the selection simply is not
 * there.
 *
 * Re-issuing it is enough, so poll until the selection is really there. Two
 * details of that check are load-bearing, because the obvious version of it
 * reports success in cases where nothing was selected:
 *
 * - **It asserts the range is inside `target`, not merely that the document has
 *   one.** The clobber path restores ProseMirror's own `state.selection`, which
 *   is collapsed only when the last real interaction was a click. Called with a
 *   non-empty selection already standing, a document-wide emptiness check would
 *   read the *previous* range and pass without ever selecting `target`.
 * - **It re-reads after a settle rather than immediately.** On the selection
 *   path `DOMObserver.onSelectionChange` flushes synchronously, but a flush
 *   queued by a *content* mutation is deferred 20ms by `flushSoon()`, and
 *   `flush()` ends by restoring `currentSelection` via `selectionToDOM`. An
 *   immediate read can therefore observe a selection that is already doomed —
 *   the poll passes, the helper returns, and the caller fails exactly as it did
 *   before this helper existed.
 *
 * Prefer this over a bare `selectText()` anywhere the test then expects the
 * selection popup.
 */
export async function selectTextStable(target: Locator): Promise<void> {
  await expect
    .poll(
      async () => {
        await target.selectText();
        return target.evaluate(async (el) => {
          // Outlast a mutation-triggered `flushSoon()` (20ms) so the value read
          // below is the selection that survives, not one about to be undone.
          await new Promise((resolve) => setTimeout(resolve, 25));
          const sel = window.getSelection();
          if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
          return el.contains(sel.getRangeAt(0).commonAncestorContainer);
        });
      },
      {
        timeout: 5_000,
        message:
          "programmatic selection never took — ProseMirror clobbered every attempt (see selectTextStable)",
      },
    )
    .toBe(true);
}

/**
 * Open the selection popup's annotate mode. Wave M (PR #776) split the popup
 * into two surfaces — selection shows the action surface (formatting +
 * highlight swatches + Annotate button); clicking Annotate reveals the
 * textarea-bearing annotate mode (`popup-annotation-input`,
 * `popup-comment-submit`, `popup-note-submit`). Tests that interact with the
 * textarea or the footer controls must call this helper after selecting text.
 *
 * To actually CREATE the annotation, follow this with `submitAnnotation` — the
 * two `*-submit` ids above now sit on audience-toggle segments and no longer
 * submit anything on their own.
 */
export async function openAnnotatePopup(page: Page): Promise<void> {
  const annotateBtn = page.locator("[data-testid='popup-annotate-btn']");
  await expect(annotateBtn).toBeVisible({ timeout: 3_000 });
  await annotateBtn.click();
  // Focused, not only visible: focus arrives a frame later, and keys typed before
  // it would replace the selected text and close the popup.
  await expect(page.locator("[data-testid='popup-annotation-input']")).toBeFocused({
    timeout: 3_000,
  });
}

/**
 * Submit the annotate composer's draft to one audience.
 *
 * `popup-note-submit` / `popup-comment-submit` are no longer submit buttons.
 * They are the two segments of an audience toggle, and the composer commits
 * through a single `popup-annotation-submit` button. Their names are kept
 * because the testid set may gain selectors but never lose one (Critical
 * Rule 7) — so a bare `.click()` on either now *silently* selects an audience
 * and submits nothing, which is why every call site routes through here.
 *
 * Two properties this asserts rather than assumes, because both are what a
 * "toggle plus commit" split can get wrong and neither fails loudly:
 *   - the segment actually took (`aria-pressed`), rather than the click
 *     landing on the sliding thumb, which is `pointer-events: none` for
 *     exactly this reason;
 *   - the commit button is enabled, so an empty-draft test that expects a
 *     no-op cannot pass by clicking a dead button.
 */
export async function submitAnnotation(page: Page, audience: "note" | "comment"): Promise<void> {
  const segment = page.locator(`[data-testid='popup-${audience}-submit']`);
  await segment.click();
  await expect(segment).toHaveAttribute("aria-pressed", "true", { timeout: 3_000 });

  const commit = page.locator("[data-testid='popup-annotation-submit']");
  await expect(commit).toBeEnabled({ timeout: 3_000 });
  await commit.click();
}

/**
 * Alpha channel of a computed CSS color, 0-1.
 *
 * `getComputedStyle` serializes an unset/`transparent` background as
 * `rgba(0, 0, 0, 0)` but an opaque one as `rgb(r, g, b)` — three components, no
 * alpha. The obvious regex for "the last number before the paren" reads the
 * BLUE channel out of the three-component form, so `rgb(0, 0, 0)` scores an
 * alpha of 0 and an opaque black fill passes a "must be transparent"
 * assertion. That is the bug this replaced.
 *
 * Counting components instead is NOT enough, and getting that wrong once is
 * why this is spelled out. Chrome already serializes this app's computed
 * backgrounds as `color(srgb ...)` and `oklch(...)`, and a digit-bearing
 * colorspace re-creates the identical failure: `color(display-p3 1 0 0)` has
 * four digit runs, so a counting parser reports an opaque red as fully
 * transparent, and `color(rec2020 0.5 0.2 0.1)` hands back the blue channel
 * again. So: anchor on the `/` that modern CSS color syntax REQUIRES before an
 * alpha, and only fall back to the legacy comma form.
 *
 * Unparseable input throws rather than defaulting. A helper whose failure mode
 * is "reports opaque" turns a broken assertion into a passing one, which is the
 * whole class of bug this exists to prevent.
 */
export function cssAlpha(color: string): number {
  const value = color.trim();
  if (value === "transparent") return 0;

  // Modern syntax: rgb() / oklch() / color() / hsl() with `/ <alpha>`.
  const slashed = /\/\s*([\d.]+)(%?)\s*\)\s*$/.exec(value);
  if (slashed) {
    const raw = Number(slashed[1]);
    return slashed[2] === "%" ? raw / 100 : raw;
  }

  // Legacy comma form: rgba(r, g, b, a) / hsla(...). Exactly four components,
  // and only for a function whose name we recognise — `color(a b c d)` is a
  // colorspace plus three channels, not four channels.
  const legacy = /^(rgba?|hsla?)\(([^)]*)\)$/i.exec(value);
  if (legacy) {
    const parts = legacy[2].split(/[\s,]+/).filter(Boolean);
    if (parts.length === 4) return Number(parts[3]);
    if (parts.length === 3) return 1;
  }

  // Anything else with a recognisable function head and no alpha is opaque:
  // `color(srgb 0.9 0.9 0.9)`, `oklch(0.55 0.14 245)`, `#rrggbb`, `red`.
  if (/^(#|[a-z-]+\()/i.test(value) || /^[a-z]+$/i.test(value)) return 1;

  throw new Error(`cssAlpha: unrecognised color serialization ${JSON.stringify(color)}`);
}

/**
 * Wait for `n` animation frames inside the page. Use after viewport resizes or
 * other DOM mutations that propagate through ResizeObserver → Svelte `$state` →
 * `$effect` → DOM, instead of `page.waitForTimeout(fixedMs)`.
 *
 * The full chain after `setViewportSize` is: CDP resize task → rAF #1 (e.g.
 * `useViewportWidth.svelte.ts:16-30` debounce) → microtask ($effect + $derived)
 * → rAF #2 (paint). Default `n=3` adds one frame of slack for CI load.
 */
export async function nextFrames(page: Page, n = 3): Promise<void> {
  await page.evaluate(
    (count) =>
      new Promise<void>((resolve) => {
        let i = 0;
        const tick = () => (++i >= count ? resolve() : requestAnimationFrame(tick));
        requestAnimationFrame(tick);
      }),
    n,
  );
}

/**
 * Click a tab's close button (#2665). The button is hidden until the pointer is
 * over the tab (opacity 0, `pointer-events: none`), so hover the tab first; a
 * bare click would fail Playwright's hit-target check. Named, not "the first
 * button": the owner mark is another button inside the tab.
 */
export async function closeTabByButton(tab: Locator): Promise<void> {
  await tab.hover();
  const close = tab.getByRole("button", { name: /^Close / });
  await expect(close).toHaveCSS("opacity", "1");
  await close.click();
}

/**
 * Open the consolidated Settings modal via the brand-menu dropdown (Wave M: the
 * old standalone gear button was replaced by a menu item inside the Tandem logo
 * dropdown). Call this wherever tests previously clicked `[data-testid='settings-btn']`.
 */
export async function openSettingsViaBrandMenu(page: Page): Promise<void> {
  await page.locator("[data-testid='titlebar-brand-menu']").click();
  await page.locator("[data-testid='brand-menu-settings']").click();
}

export type RailSide = "left" | "right";

/**
 * A rail's resize-handle testid — the presence of which is how every spec
 * detects rail visibility. The shells' own testids (`rail-float-left` /
 * `rail-float-right`) cannot serve: they are conditional on the floating state,
 * so their absence does not mean the rail is closed.
 *
 * The right entry is NOT `right-panel-resize-handle`: `layout/RailShell.svelte`
 * names the two strips in one ternary, and the right one has no side prefix.
 * Both literals are in the testid snapshot, so a rename there diffs it. One
 * copy for the specs, here — reference it rather than re-typing either literal.
 */
export const RAIL_HANDLE_TESTID: Record<RailSide, string> = {
  left: "left-panel-resize-handle",
  right: "panel-resize-handle",
};

const RAIL_TOGGLE_KEY: Record<RailSide, string> = {
  left: "Alt+Shift+ArrowLeft",
  right: "Alt+Shift+ArrowRight",
};

/**
 * Put a rail into the requested visibility state and return its handle locator.
 *
 * Toggles only when needed, so a spec never has to assume the product defaults
 * (`leftPanelVisible: false` / `rightPanelVisible: true` today) — if one flips,
 * the count assertion here reports it rather than a later assertion measuring a
 * phantom. Wave M removed the titlebar toggle buttons; keyboard drives it.
 */
export async function setRailVisible(
  page: Page,
  side: RailSide,
  visible: boolean,
): Promise<Locator> {
  const handle = page.locator(`[data-testid='${RAIL_HANDLE_TESTID[side]}']`);
  const alreadyVisible = (await handle.count()) > 0;
  if (alreadyVisible !== visible) {
    await page.keyboard.press(RAIL_TOGGLE_KEY[side]);
  }
  await expect(handle).toHaveCount(visible ? 1 : 0, { timeout: 3_000 });
  return handle;
}

/** Success-payload shape for `tandem_status` consumed by `cleanupAllOpenDocuments`. */
type StatusData = {
  openDocuments?: Array<{ documentId: string }>;
};

/**
 * Close every document the server thinks is open. Safe to call in afterEach
 * even when a test opened nothing — the loop just no-ops on an empty list.
 * Swallows errors because the server may already be shutting down.
 */
export async function cleanupAllOpenDocuments(mcp: McpTestClient): Promise<void> {
  try {
    // McpTestClient.callTool throws on SDK-level errors and on Tandem's
    // `{ error: true, ... }` envelope, and returns the parsed envelope on
    // success; the `error === false` narrow is kept for the type.
    const status = (await mcp.callTool("tandem_status")) as ToolResponse<StatusData>;
    const docs = status.error === false ? (status.data.openDocuments ?? []) : [];
    await Promise.all(docs.map((d) => mcp.callTool("tandem_close", { documentId: d.documentId })));
  } catch (err) {
    // Server may be shutting down — log so genuine regressions aren't silently
    // swallowed by an afterEach hook.
    console.warn("cleanupAllOpenDocuments failed:", err);
  }
}

/**
 * Clear the chat history via `DELETE /api/chat`. Chat lives in CTRL_ROOM and
 * outlives the page, so a chat spec's `afterEach` clears it for the next spec.
 * Best-effort — a failure must not mask the assertion that just ran — but said
 * out loud under `tag`, because a later chat spec would otherwise inherit stale
 * messages.
 */
export async function clearChat(tag: string): Promise<void> {
  try {
    const res = await fetch(`http://127.0.0.1:${E2E_MCP_PORT}/api/chat`, { method: "DELETE" });
    if (!res.ok) console.warn(`[${tag}] clearing chat answered ${res.status}`);
  } catch (err) {
    console.warn(`[${tag}] clearing chat failed:`, err);
  }
}

// Turns on Windows High Contrast emulation.
// NOT `test.use({ forcedColors: "active" })`.
//
// That is the documented option and it is inert here: on Playwright 1.58 with
// bundled headless Chromium 145, `matchMedia("(forced-colors: active)")`
// reports false under it — verified on a blank `setContent` page, so it is the
// emulation and not anything about Tandem. It fails silently, which is the
// dangerous shape: every assertion in forced-colors.spec.ts would have run against ordinary
// rendering and passed, reporting a criterion as covered that was never once
// exercised. That is precisely what that file's guard test exists to catch, and
// it caught it on the first run.
//
// The same emulation driven straight over CDP does work, so this sends
// `Emulation.setEmulatedMedia` itself. Chromium-only, which is acceptable: the
// criterion is Windows High Contrast, and Tandem's desktop WebView is Chromium.
export async function enableForcedColors(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [{ name: "forced-colors", value: "active" }],
  });
}

/**
 * Does this element actually receive clicks at its own centre? `toBeVisible()`
 * passes on an element that is clipped (#1302) or painted under another layer
 * such as a modal scrim (#2257), so a user can neither see nor click it.
 */
export async function ownsItsPixels(locator: Locator): Promise<boolean> {
  return locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && el.contains(hit);
  });
}

/**
 * The warning notices a local-model settings write admitted through the
 * development allowance raises (#1123 part B, R10.3; ADR-039's owed item for
 * the Models specs). The E2E client is the Vite page, not Tandem's own window,
 * so every such write is announced: the switch to the local model, a change
 * of the answering local model, and commenting switched on. Prefixes, because
 * the answering-model notice names the model.
 */
export const ALLOWANCE_NOTICE_PREFIXES: readonly string[] = [
  "Your chat was set to be answered by a local model.",
  "The local model used when your chat is answered by a local model was set or changed",
  "Local models were allowed to comment on and suggest changes to your documents.",
];

/**
 * The warning and error toast cards: what `[role='alert']` on a card used to
 * match, before the cards stopped carrying a live role (#2489).
 */
export const ALERT_TOAST_CARDS =
  "[data-testid='toast-container'] > [data-toast-severity='warning'], " +
  "[data-testid='toast-container'] > [data-toast-severity='error']";

/**
 * Every warning toast on the page is one of the allowance's notices — the
 * Models specs EXPECT those (their writes are not own-window writes) and
 * nothing else. A cloud-model write raises none; a local-model write raises
 * the answering one only when it changes which local model answers (its
 * entry, endpoint or model id), or when a local model starts answering
 * (`noticeAnsweringChange` in `src/server/local-model/collaborator.ts`).
 */
export async function expectOnlyAllowanceNotices(
  page: Page,
  extra: readonly string[] = [],
): Promise<void> {
  const texts = await page.locator(ALERT_TOAST_CARDS).allInnerTexts();
  for (const text of texts) {
    expect(
      [...ALLOWANCE_NOTICE_PREFIXES, ...extra].some((p) => text.includes(p)),
      `an unexpected warning toast: ${text}`,
    ).toBe(true);
  }
}

// --- Local-model server state, reset from Node (#1123 PR 8a, ADR-039) --------
//
// The models registry, who answers chat, the commenting switch and chat all
// live on the SERVER and outlive the page, the context and the spec. A test
// that dies with chat set to the local model would send every later spec's
// chat to a model that is gone. So each flag-gated spec resets them from Node,
// before `page.goto` and again after the test: Node needs no page, so a crashed
// page, a retry and `afterAll` are all covered.
//
// Every request carries `Origin: <the Vite page's origin>`, the one origin the
// harness's development allowance names (`playwright.config.ts`), because the
// settings routes answer only Tandem's own window or that allowance. Node's
// `fetch` sends an explicit `Origin` header as given (measured on Node 22).

/** The page origin the allowance names. */
export const E2E_PAGE_ORIGIN = `http://127.0.0.1:${E2E_VITE_PORT}`;
const E2E_API = `http://127.0.0.1:${E2E_MCP_PORT}`;

async function modelsFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { Origin: E2E_PAGE_ORIGIN };
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  return fetch(`${E2E_API}${path}`, { ...init, headers });
}

async function jsonOrThrow<T>(res: Response, what: string): Promise<T> {
  if (!res.ok) throw new Error(`${what} answered ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

/** The models registry as the server holds it now, with its ETag. */
export async function readServerModels(): Promise<ModelsGetResponse> {
  return jsonOrThrow<ModelsGetResponse>(await modelsFetch(API_MODELS), `GET ${API_MODELS}`);
}

/** Who answers chat, as the server holds it now. */
export async function readServerAnswerer(): Promise<string> {
  const body = await jsonOrThrow<{ answerer: string }>(
    await modelsFetch(API_MODELS_CHAT_ANSWERER),
    `GET ${API_MODELS_CHAT_ANSWERER}`,
  );
  return body.answerer;
}

/** Set who answers chat from Node, as an allowance write; throws unless it took. */
export async function setServerAnswerer(answerer: "claude" | "local"): Promise<void> {
  const body = await jsonOrThrow<{ answerer: string }>(
    await modelsFetch(API_MODELS_CHAT_ANSWERER, {
      method: "POST",
      body: JSON.stringify({ answerer }),
    }),
    `POST ${API_MODELS_CHAT_ANSWERER}`,
  );
  if (body.answerer !== answerer) {
    throw new Error(`POST ${API_MODELS_CHAT_ANSWERER} left the answerer at ${body.answerer}`);
  }
}

/**
 * Replace the server's models registry with `file`, then read it back and
 * throw unless the server holds exactly `file`. One retry on 409 (a write that
 * landed between the GET and the POST); any other refusal throws. A test that
 * seeds after `page.goto` must reload: the page's Models store holds the old
 * list and ETag.
 */
export async function seedModels(file: ModelsFile): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const { etag } = await readServerModels();
    const res = await modelsFetch(API_MODELS, {
      method: "POST",
      body: JSON.stringify({ file, ifMatch: etag }),
    });
    if (res.status === 409 && attempt === 1) continue;
    await jsonOrThrow(res, `POST ${API_MODELS}`);
    break;
  }
  const back = (await readServerModels()).file;
  if (!isDeepStrictEqual(back, file)) {
    throw new Error(
      `the server holds ${JSON.stringify(back)} after seeding ${JSON.stringify(file)}`,
    );
  }
}

/** An empty registry. */
export const EMPTY_MODELS_FILE: ModelsFile = {
  schemaVersion: MODELS_SCHEMA_VERSION,
  models: [],
  defaultModelId: null,
};

/**
 * Put every piece of local-model server state back to its default: no models,
 * chat answered by Claude, local models not allowed to comment, chat cleared.
 * Reads each back and throws on any difference, so a 403 or 409 can never
 * pass silently. Chat has no read route; its DELETE's status is checked.
 */
export async function resetLocalModelState(tag: string): Promise<void> {
  await seedModels(EMPTY_MODELS_FILE);
  await setServerAnswerer("claude");
  const settings = await jsonOrThrow<{ editing: boolean }>(
    await modelsFetch(API_MODELS_LOCAL_SETTINGS, {
      method: "POST",
      body: JSON.stringify({ editing: false }),
    }),
    `[${tag}] POST ${API_MODELS_LOCAL_SETTINGS}`,
  );
  if (settings.editing !== false) {
    throw new Error(`[${tag}] local-model commenting is still on after the reset`);
  }
  const chat = await fetch(`${E2E_API}${API_CHAT}`, { method: "DELETE" });
  if (!chat.ok) throw new Error(`[${tag}] DELETE ${API_CHAT} answered ${chat.status}`);

  const models = (await readServerModels()).file;
  const answerer = await readServerAnswerer();
  const editing = (
    await jsonOrThrow<{ editing: boolean }>(
      await modelsFetch(API_MODELS_LOCAL_SETTINGS),
      `[${tag}] GET ${API_MODELS_LOCAL_SETTINGS}`,
    )
  ).editing;
  if (!isDeepStrictEqual(models, EMPTY_MODELS_FILE) || answerer !== "claude" || editing !== false) {
    throw new Error(
      `[${tag}] the local-model reset did not hold: models=${JSON.stringify(models)} ` +
        `answerer=${answerer} editing=${String(editing)}`,
    );
  }
}

/**
 * Drag-select the first paragraph, releasing the pointer at `releaseX`
 * (default: up to 220px into the line, so the drag stays on it).
 *
 * The popup's horizontal origin is the raw `pointerup` clientX (Toolbar.svelte's
 * `onPointerUp` sets `pointerAnchorX = e.clientX`), NOT where the text ends — so
 * releasing past the end of the line is what makes the anchor, and therefore the
 * `maxLeft` clamp, controllable from a test instead of a function of whatever
 * width the fixture's prose happens to render at.
 */
export async function dragSelectFirstLine(
  page: Page,
  editor: Locator,
  releaseX?: number,
): Promise<void> {
  // The FIRST line box, not the element box. At a narrow viewport the paragraph
  // wraps, and the element box's vertical centre then lands in the gap between
  // the two lines — the drag selects nothing and every assertion downstream goes
  // vacuous. Measured: at 620px this paragraph is 51px tall over two lines.
  const box = await editor
    .locator("p")
    .first()
    .evaluate((el) => {
      // A Range over the contents, NOT el.getClientRects() — a block element
      // reports one border-box rect however many lines it wraps to, so the
      // "first line" read off the element IS the whole paragraph, and at a
      // narrow viewport its vertical centre lands in the gap between two lines
      // where the drag selects nothing.
      const range = document.createRange();
      range.selectNodeContents(el);
      const line = range.getClientRects()[0];
      return { x: line.x, y: line.y, width: line.width, height: line.height };
    });
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + 2, y);
  await page.mouse.down();
  await page.mouse.move(releaseX ?? box.x + Math.min(box.width - 4, 220), y, { steps: 8 });
  await page.mouse.up();
}

/** What Rust returns for the editor's right-click menu; a Rust test holds the file to it. */
export const EDITOR_CONTEXT_MENU_ITEMS = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, "../fixtures/editor-context-menu.json"), "utf8"),
);

/**
 * Stand in for the Windows desktop shell, before the page loads: each named command
 * answers with its value, and every other command is refused.
 */
export async function standInForDesktopShell(
  page: Page,
  answers: Record<string, unknown>,
): Promise<void> {
  await page.addInitScript((known) => {
    Object.defineProperty(navigator, "platform", { get: () => "Win32" });
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        transformCallback: () => 0,
        metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
        invoke: async (command: string) => {
          if (command in known) return known[command];
          throw new Error(`${command} is not available in this test`);
        },
      },
    });
  }, answers);
}
