import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { E2E_MCP_PORT } from "../../scripts/test-ports.js";
import { PANEL_WIDTH_KEYS, TANDEM_SETTINGS_KEY } from "../../src/shared/constants";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  clearChat,
  createFixtureDir,
  McpTestClient,
  nextFrames,
  selectTextStable,
  setRailVisible,
} from "./helpers";

/**
 * Faults that showed in the Windows app on 2027-01-01, two of them only with the
 * side panel at its narrowest: a tab's count over its label, the chat's message
 * box cut off at the foot of a low window, and margin cards faded twice in Solo.
 */

test.describe.configure({ timeout: 90_000 });

let mcp: McpTestClient;
let dir = "";

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  dir = createFixtureDir("sample.md");
  await mcp.callTool("tandem_open", { filePath: path.join(dir, "sample.md") });
  await mcp.callTool("tandem_comment", { from: 2, to: 8, text: "A comment on the title." });
});
test.afterEach(async () => {
  await clearChat("narrow-panel");
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(dir);
});

async function boot(page: Page, theme: string, panel: number, size: [number, number]) {
  await page.setViewportSize({ width: size[0], height: size[1] });
  await page.addInitScript(
    ([key, theme, widthKey, panel]) => {
      localStorage.setItem("tandem:console-unlocked", "1");
      localStorage.setItem(widthKey, panel);
      localStorage.setItem(
        key,
        JSON.stringify({
          ...JSON.parse(localStorage.getItem(key) ?? "{}"),
          theme,
          marginView: true,
          leftPanelVisible: true,
          rightPanelVisible: true,
          soloRailHidden: false,
        }),
      );
    },
    [TANDEM_SETTINGS_KEY, theme, PANEL_WIDTH_KEYS.right, String(panel)] as const,
  );
  await page.goto("/");
  await expect(page.locator(".tiptap [data-annotation-id]").first()).toBeVisible({
    timeout: 15_000,
  });
}

for (const theme of ["light", "console"]) {
  test(`Solo fades a card once, in the margin as in the panel (${theme})`, async ({ page }) => {
    await boot(page, theme, 300, [1900, 900]);
    await page.getByTestId("mode-solo-btn").click();
    try {
      // The margin's cards step aside while the panel lists the same comments.
      for (const place of [".margin-bubble", ".rail-full-right"]) {
        await setRailVisible(page, "right", place !== ".margin-bubble");
        if (place !== ".margin-bubble") await page.getByTestId("annotations-tab").click();
        const card = page.locator(`${place} .tandem-annotation-card`).first();
        await expect(card).toBeVisible();
        const strength = () =>
          card.evaluate((el) => {
            let left = 1;
            for (let at: Element | null = el; at; at = at.parentElement) {
              const { filter, opacity } = getComputedStyle(at);
              left *= Number(opacity) * Number(/opacity\(([\d.]+)\)/.exec(filter)?.[1] ?? 1);
            }
            return left;
          });
        await expect.poll(strength, { message: place }).toBeCloseTo(0.45, 2);
      }
    } finally {
      // The mode lives on the server, and Solo would dim the next spec's cards.
      const tandem = page.getByTestId("mode-tandem-btn");
      await tandem.click({ timeout: 5_000 });
      await expect(tandem).toHaveAttribute("aria-pressed", "true");
    }
  });

  test(`a count leaves its tab's label alone at every panel width (${theme})`, async ({ page }) => {
    for (const panel of [200, 230, 260, 299, 300]) {
      await boot(page, theme, panel, [1200, 800]);
      await page.getByTestId("chat-tab").click();
      await expect(page.locator(".rail-tab-badge")).toBeVisible();
      const gaps = await page
        .locator(".rail-tabs-track")
        .last()
        .evaluate((track) => {
          const label = (tab: Element) => {
            const range = document.createRange();
            range.selectNodeContents(
              [...tab.childNodes].find((n) => n.textContent?.trim()) as Node,
            );
            return range.getBoundingClientRect();
          };
          const [first, last] = [...track.querySelectorAll(".rail-tab")];
          const count = track.querySelector(".rail-tab-badge")?.getBoundingClientRect();
          const box = last.getBoundingClientRect();
          return {
            count: (count?.left ?? 0) - label(first).right,
            start: label(first).left - first.getBoundingClientRect().left,
            end: box.right - label(last).right,
            track: track.getBoundingClientRect().right - box.right,
          };
        });
      for (const [edge, gap] of Object.entries(gaps))
        expect.soft(gap, `${edge} at ${panel}px`).toBeGreaterThanOrEqual(edge === "track" ? 0 : 1);
    }
  });
}

test("the chat's message box stays in view in the smallest Console window", async ({ page }) => {
  await boot(page, "console", 200, [800, 600]);
  // "Review only" gives the bottom bar another row, which the panel makes room for.
  const uploaded = await page.request.post(`http://127.0.0.1:${E2E_MCP_PORT}/api/upload`, {
    data: { fileName: "dropped.md", content: "Dropped text.\n" },
  });
  expect(uploaded.ok()).toBe(true);
  await expect(page.getByTestId("make-editable-btn")).toBeVisible();
  await page.getByTestId("chat-tab").click();
  const box = page.getByTestId("chat-composer-input");
  await box.fill("Hello");
  await box.press("Enter");
  await expect(page.getByTestId("clear-chat-btn")).toBeVisible();
  // Going to the chat with words selected adds a row over the message box.
  await page.getByTestId("annotations-tab").click();
  await selectTextStable(page.locator(".tiptap p").first());
  await page.getByTestId("chat-tab").click();
  await expect(page.getByTestId("chat-panel")).toContainText("with selection");
  await expect(page.getByTestId("chat-owner-line")).toBeVisible();

  // The height a banner over the panel leaves, whether or not this run shows one.
  for (const height of [300, 359, 360, 390, 430]) {
    for (const draft of ["", "Hi", "Two\nlines", "A long message.\n".repeat(12)]) {
      await box.fill(draft);
      await page.getByTestId("chat-panel").evaluate((panel, h) => {
        panel.style.flex = "none";
        panel.style.height = `${h}px`;
        // The third key the row can hold.
        const row = panel.querySelector(".chat-head-row") as HTMLElement;
        if (!row.querySelector(".long")) {
          const long = row.querySelector("button")?.cloneNode(true) as HTMLElement;
          long.classList.add("long");
          long.textContent = "Turn off Tandem's Claude";
          row.prepend(long);
          // And a note under who answers, over three lines.
          const line = panel.querySelector("[data-testid='chat-owner-line']") as HTMLElement;
          const note = line.cloneNode(true) as HTMLElement;
          note.removeAttribute("data-testid");
          note.textContent = "This session stopped checking in, so its answers may be late.";
          line.after(note);
        }
      }, height);
      await nextFrames(page, 4);
      const out = await page.getByTestId("chat-panel").evaluate((panel) => {
        const edge = panel.getBoundingClientRect();
        return [...panel.querySelectorAll(".chat-head-row button, .chat-textarea, .chat-send-btn")]
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.left < edge.left || r.right > edge.right || r.bottom > edge.bottom + 0.5;
          })
          .map((el) => el.className);
      });
      const name = `${height}px, message ${JSON.stringify(draft.slice(0, 9))}`;
      expect.soft(out, name).toEqual([]);
      // Squeezed or not, it fills its row beside Send, and scrolls only if it must.
      const at = await box.evaluate((el: HTMLElement) => ({
        gap: (el.nextElementSibling as Element).getBoundingClientRect().height - el.offsetHeight,
        hidden: el.scrollHeight - el.clientHeight > 1,
        overflow: getComputedStyle(el).overflowY,
      }));
      expect.soft(Math.abs(at.gap), name).toBeLessThan(1);
      expect.soft(at.overflow, name).toBe(at.hidden ? "auto" : "hidden");
      expect.soft(at.hidden, name).toBe(draft.length > 20);
    }
  }
});
