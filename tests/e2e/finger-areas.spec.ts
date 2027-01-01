import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import {
  cleanupAllOpenDocuments,
  cleanupFixtureDir,
  createFixtureDir,
  McpTestClient,
  setRailVisible,
} from "./helpers";

/**
 * Room for a finger (finger-areas.css): taller rows in a menu that a finger opened, and a
 * wider place to press around small buttons.
 */

test.use({ hasTouch: true, viewport: { width: 1400, height: 760 } });

let mcp: McpTestClient;
let tmpDir: string;

test.beforeEach(async () => {
  mcp = new McpTestClient();
  await mcp.connect();
  tmpDir = createFixtureDir("sample.md");
  writeFileSync(
    path.join(tmpDir, "sample.md"),
    "# Title\n\nFiller here and there\n\n## Parent\n\n- [ ] one task\n- [ ] another\n\ntext [link](https://a.b)\n",
  );
});

test.afterEach(async () => {
  await cleanupAllOpenDocuments(mcp);
  await mcp.close();
  cleanupFixtureDir(tmpDir);
});

async function open(page: Page, theme: string) {
  await page.addInitScript((s) => localStorage.setItem("tandem:settings", JSON.stringify(s)), {
    theme,
  });
  await mcp.callTool("tandem_open", { filePath: path.join(tmpDir, "sample.md") });
  await mcp.callTool("tandem_comment", { from: 10, to: 16, text: "A comment" });
  await mcp.callTool("tandem_comment", { from: 17, to: 21, text: "Other", suggestedText: "xx" });
  await page.goto("/");
  await expect(page.locator(".tandem-editor h2")).toBeVisible({ timeout: 10_000 });
}

const MENUS = [
  ["brand", '[data-testid="titlebar-brand-menu"]', '[data-testid="titlebar-brand-menu-popover"]'],
  ["display", '[data-testid="display-menu-trigger"]', '[data-testid="display-menu"]'],
  [
    "decorations",
    '[data-testid="decorations-menu-caret"]',
    '[role="menu"][aria-label="Decorations"]',
  ],
  [
    "heading",
    '[aria-label^="Heading"][aria-haspopup]',
    '[role="menu"][aria-label="Heading level"]',
  ],
] as const;

/** A real tap, in a browser that also has a mouse: a phone-like page shows every ×. */
async function tap(page: Page, x: number, y: number, radius = 1) {
  const cdp = await page.context().newCDPSession(page);
  const finger = { x, y, radiusX: radius, radiusY: radius };
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [finger] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
}

test.describe("with a mouse as well", () => {
  test.use({ hasTouch: false });

  test("a tap never closes a tab by a × that wasn't showing", async ({ page }) => {
    await open(page, "light");
    await mcp.callTool("tandem_scratchpad", {});
    await expect(page.locator(".tab-pill")).toHaveCount(2);
    await page.mouse.move(700, 600);
    const other = page.locator(".tab-pill[aria-selected='false']");
    const name = await other.getAttribute("data-testid");
    const close = other.locator(".tab-close");
    await expect(close).toHaveCSS("opacity", "0");
    const r = (await close.boundingBox())!;
    await tap(page, r.x + r.width / 2, r.y + r.height / 2);
    await expect(page.locator(`[data-testid="${name}"]`)).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(".tab-pill")).toHaveCount(2);

    // Now it shows on every tab, and a tap on it means it.
    for (const shown of await page.locator(".tab-close").all()) {
      await expect(shown).toHaveCSS("opacity", "1");
    }
    await tap(page, r.x + r.width / 2, r.y + r.height / 2);
    await expect(page.locator(".tab-pill")).toHaveCount(1);
  });

  // The browser moves a tap to the nearest small button under the finger.
  for (const theme of ["light", "console"]) {
    test(`${theme}: a tap on the end of a tab's name never closes the tab`, async ({ page }) => {
      await open(page, theme);
      await mcp.callTool("tandem_scratchpad", {});
      const tabs = page.locator(".tab-pill");
      await expect(tabs).toHaveCount(2);
      await tap(page, 700, 600);
      await expect(page.locator("html")).toHaveAttribute("data-finger", "");
      // Up to 2px is still the button's, for a mouse too.
      for (const beside of [3, 6, 9, 12]) {
        const other = page.locator(".tab-pill[aria-selected='false']");
        const name = await other.getAttribute("data-testid");
        const r = (await other.locator(".tab-close").boundingBox())!;
        await tap(page, r.x - beside, r.y + r.height / 2, 12);
        await expect(page.getByTestId(name!), `${beside}px`).toHaveAttribute(
          "aria-selected",
          "true",
        );
        await expect(tabs).toHaveCount(2);
      }
      const close = tabs.first().locator(".tab-close");
      const r = (await close.boundingBox())!;
      await tap(page, r.x + 2, r.y + r.height / 2, 12);
      await expect(tabs).toHaveCount(1);
    });
  }

  test("a tab is renamed by finger", async ({ page }) => {
    await open(page, "light");
    const name = page.locator("[data-testid^='tab-name-']").first();
    const r = (await name.boundingBox())!;
    const [x, y] = [r.x + r.width / 2, r.y + r.height / 2];
    await tap(page, x, y);
    await page.waitForTimeout(600);
    await expect(page.locator("html")).toHaveAttribute("data-finger", "");
    await tap(page, x, y);
    await tap(page, x, y);
    const input = page.locator("[data-testid^='tab-rename-input-']");
    await expect(input).toBeFocused();
    await page.waitForTimeout(600);
    await tap(page, x + 8, y);
    await expect(input).toBeFocused();
  });
});

for (const theme of ["light", "console"]) {
  test(`${theme}: buttons that wrap in a narrow panel keep their own taps`, async ({ page }) => {
    await open(page, theme);
    await page.getByTestId("annotations-tab").click();
    await page.waitForTimeout(500);
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-finger", "");
      document.querySelector<HTMLElement>(".bulk-row")!.style.width = "150px";
    });
    const [accept, dismiss] = await Promise.all(
      ["bulk-accept-btn", "bulk-dismiss-btn"].map((id) => page.getByTestId(id).boundingBox()),
    );
    expect(dismiss!.y).toBeGreaterThan(accept!.y + accept!.height);
    const at = (x: number, y: number) =>
      page.evaluate(
        ([px, py]) => document.elementFromPoint(px, py)?.closest("button")?.dataset.testid,
        [x, y],
      );
    const below = (r: typeof accept, by: number) => at(r!.x + 20, r!.y + r!.height + by);
    expect(await below(accept, -1)).toBe("bulk-accept-btn");
    expect(await below(accept, 1)).toBe("bulk-accept-btn");
    expect(await at(dismiss!.x + 20, dismiss!.y - 1)).toBe("bulk-dismiss-btn");
    expect(await at(dismiss!.x + 20, dismiss!.y + 1)).toBe("bulk-dismiss-btn");

    // Export goes under Filter in a panel of the usual width.
    const [filter, exporting] = await Promise.all(
      ["filter-bar-toggle", "comments-export-open"].map((id) => page.getByTestId(id).boundingBox()),
    );
    if (exporting!.y > filter!.y + filter!.height) {
      const x = Math.max(filter!.x, exporting!.x) + 4;
      expect(await at(x, filter!.y + filter!.height + 3)).toBe("filter-bar-toggle");
      expect(await at(x, exporting!.y - 3)).toBe("comments-export-open");
    }
  });
}

for (const theme of ["light", "console"]) {
  test(`${theme}: a menu has taller rows by finger only, and stays in the window`, async ({
    page,
  }) => {
    await open(page, theme);
    for (const [name, trigger, menu] of MENUS) {
      const lowest = async (how: "tap" | "click") => {
        await page.locator(trigger)[how]();
        const rows = page.locator(menu).locator("button:visible");
        await expect(rows.first()).toBeVisible();
        const boxes = await rows.evaluateAll((all) =>
          all.map((row) => row.getBoundingClientRect()).map((r) => ({ h: r.height, b: r.bottom })),
        );
        const scrolls = await page
          .locator(menu)
          .evaluate((el) => el.scrollHeight > el.clientHeight);
        if (!scrolls) expect(Math.max(...boxes.map((r) => r.b)), name).toBeLessThanOrEqual(760);
        await page.keyboard.press("Escape");
        await expect(page.locator(menu)).toBeHidden();
        return Math.min(...boxes.map((r) => r.h));
      };
      expect(await lowest("tap"), `${name} by finger`).toBeGreaterThanOrEqual(40);
      expect(await lowest("click"), `${name} by mouse`).toBeLessThan(40);
    }
  });

  for (const tab of ["annotations-tab", "chat-tab"]) {
    test(`${theme}, ${tab}: wider areas move nothing and take nothing from another button`, async ({
      page,
    }) => {
      await open(page, theme);
      await setRailVisible(page, "left", true);
      await page.getByTestId(tab).click();
      await page.mouse.move(700, 600);
      await page.waitForTimeout(500);

      const report = await page.evaluate(() => {
        const root = document.documentElement;
        const all = [
          ...document.querySelectorAll<HTMLElement>(
            "button, a[href], input, textarea, label, [role=tab], [role=button]",
          ),
        ].filter((el) => el.getBoundingClientRect().width > 0 && !el.closest("[inert]"));
        // Nine points of each one, and what a press there reaches.
        const reached = (el: HTMLElement) => {
          const r = el.getBoundingClientRect();
          const at = (f: number, size: number) => 1 + f * (size - 2);
          return [0, 0.5, 1].flatMap((fx) =>
            [0, 0.5, 1].map((fy) => {
              const x = r.left + at(fx, r.width);
              const y = r.top + at(fy, r.height);
              return document.elementFromPoint(x, y)?.closest("button, a, input, textarea, label");
            }),
          );
        };
        const name = (el?: Element | null) =>
          el ? el.getAttribute("data-testid") || el.getAttribute("aria-label") || el.className : "";
        const rect = (el: HTMLElement) => JSON.stringify(el.getBoundingClientRect());
        root.removeAttribute("data-finger");
        const before = all.map((el) => ({ rect: rect(el), at: reached(el) }));
        root.setAttribute("data-finger", "");
        const wrong: string[] = [];
        all.forEach((el, i) => {
          if (rect(el) !== before[i].rect) wrong.push(`${name(el)} moved`);
          reached(el).forEach((now, j) => {
            const was = before[i].at[j];
            // The strip beside a panel lies over a fold arrow and hands it the tap
            // (text-touch.spec.ts).
            if (el.matches(".tandem-heading-chevron")) return;
            if (now !== was && was === el) wrong.push(`${name(el)} lost a point to ${name(now)}`);
          });
        });
        return wrong;
      });
      expect(report).toEqual([]);
    });
  }
}

test("a press just outside a small button reaches it, by finger only", async ({ page }) => {
  await open(page, "light");
  await page.getByTestId("annotations-tab").click();
  await page.waitForTimeout(500);
  const tops = (finger: boolean) =>
    page.evaluate((on) => {
      document.documentElement.toggleAttribute("data-finger", on);
      const wanted = [
        '[data-testid="mode-solo-btn"]',
        '.format-tools [aria-label="Bold"]',
        '[data-testid="chat-tab"]',
        '[data-testid="annotation-sort-toggle"]',
        ".aca-btn",
        ".tab-add-new",
        ".tab-add-menu",
        ".tandem-list-checkbox",
      ];
      return wanted.filter((selector) => {
        const el = document.querySelector(selector)!;
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top - 4);
        return !!hit && el.contains(hit);
      });
    }, finger);
  expect(await tops(false)).toEqual([]);
  expect(await tops(true)).toHaveLength(8);
});

test("beside a Console card's keys a press reaches them, by finger only", async ({ page }) => {
  await open(page, "console");
  await page.getByTestId("annotations-tab").click();
  await page.waitForTimeout(500);
  const reached = (finger: boolean) =>
    page.evaluate((on) => {
      document.documentElement.toggleAttribute("data-finger", on);
      const card = document.querySelector(".console-card")!; // a later one can be cut off
      const keys = card.querySelectorAll<HTMLElement>(".aca-btn, .art-reply > button");
      return [...keys].map((key) => {
        const { left, top, height } = key.getBoundingClientRect();
        const hit = document.elementFromPoint(left - 7, top + height / 2);
        return !!hit && key.contains(hit);
      });
    }, finger);
  expect(await reached(false)).not.toContain(true);
  const byFinger = await reached(true);
  expect(byFinger).toHaveLength(3);
  expect(byFinger).not.toContain(false);
});
