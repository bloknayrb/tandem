import { afterEach, describe, expect, it, vi } from "vitest";
import { consoleBarHeight } from "../../src/client/shell/console-bar-height.js";
import {
  INSERT_KEY_HEIGHT,
  KEY_COLUMN_MIN_HEIGHT,
  keyColumn,
  keyColumnFits,
  keyColumnReserve,
} from "../../src/client/shell/key-column.js";

const space = { width: 1440, height: 900, bannerBottom: 0, footer: 82 };
/** The shortest window the column fits in with nothing above it. */
const LIMIT = KEY_COLUMN_MIN_HEIGHT + 64 + 82;

describe("keyColumnFits", () => {
  it("needs the width for a document beside it", () => {
    expect(keyColumnFits({ ...space, width: 1101 }, false)).toBe(true);
    // The row's own narrow layout starts here, so an open column gets no slack.
    expect(keyColumnFits({ ...space, width: 1100 }, true)).toBe(false);
  });

  it("needs the height for every key", () => {
    expect(keyColumnFits({ ...space, height: LIMIT }, false)).toBe(true);
    expect(keyColumnFits({ ...space, height: LIMIT - 1 }, false)).toBe(false);
  });

  it("needs one key more in a .pmd", () => {
    const tall = { ...space, height: LIMIT + INSERT_KEY_HEIGHT };
    expect(keyColumnFits(tall, false, true)).toBe(true);
    expect(keyColumnFits({ ...tall, height: tall.height - 1 }, false, true)).toBe(false);
  });

  it("counts banners and density, which a media query cannot see", () => {
    expect(keyColumnFits({ ...space, height: LIMIT, bannerBottom: 96 }, false)).toBe(false);
    expect(keyColumnFits({ ...space, height: LIMIT + 40, bannerBottom: 96 }, false)).toBe(true);
    expect(keyColumnFits({ ...space, height: LIMIT, footer: 86 }, false)).toBe(false);
  });

  it("holds an open column a little past the limit, so it can't flicker", () => {
    expect(keyColumnFits({ ...space, height: LIMIT - 8 }, true)).toBe(true);
    expect(keyColumnFits({ ...space, height: LIMIT - 9 }, true)).toBe(false);
  });
});

describe("keyColumn", () => {
  const root = document.documentElement;
  const shown = () => root.hasAttribute("data-console-keys");
  let action: ReturnType<typeof keyColumn> | undefined;

  afterEach(() => {
    action?.destroy();
    action = undefined;
    root.removeAttribute("data-theme");
    root.removeAttribute("style");
    vi.unstubAllGlobals();
  });

  it("follows the theme and the banners, and leaves with the toolbar", async () => {
    vi.stubGlobal("innerWidth", 1440);
    vi.stubGlobal("innerHeight", 800);
    root.dataset.theme = "warm";
    root.style.setProperty("--console-keys-space", "116px");
    root.style.setProperty("--tandem-status-clearance", "70px");
    action = keyColumn(document.createElement("div"));
    expect(shown()).toBe(false);
    expect(keyColumnReserve()).toBe(0);

    root.dataset.theme = "console";
    await vi.waitFor(() => expect(shown()).toBe(true));
    expect(keyColumnReserve()).toBe(116);

    root.style.setProperty("--tandem-banner-stack-bottom", "200px");
    await vi.waitFor(() => expect(shown()).toBe(false));
    root.style.setProperty("--tandem-banner-stack-bottom", "0px");
    await vi.waitFor(() => expect(shown()).toBe(true));

    action.destroy();
    action = undefined;
    expect(shown()).toBe(false);
    expect(keyColumnReserve()).toBe(0);
  });

  it("comes back when the bar needs its extra row only while the column is away", async () => {
    vi.stubGlobal("innerWidth", 1150);
    vi.stubGlobal("innerHeight", LIMIT);
    vi.stubGlobal("ResizeObserver", undefined);
    root.dataset.theme = "console";
    root.style.setProperty("--console-keys-space", "116px");
    root.style.setProperty("--tandem-status-clearance", "70px");
    let withColumn = 106;
    const bar = document.createElement("div");
    const corner = bar.appendChild(document.createElement("span"));
    document.body.append(bar);
    bar.getBoundingClientRect = () => new DOMRect(0, 0, 500, shown() ? withColumn : 106);
    const published = consoleBarHeight(corner);
    action = keyColumn(document.createElement("div"));
    expect(shown()).toBe(false);

    // Typing writes other values to <html>'s style; none of them is worth a measure.
    const measure = vi.spyOn(bar, "getBoundingClientRect");
    root.style.setProperty("--tandem-composer-reach", "12px");
    await new Promise((done) => setTimeout(done));
    expect(measure).not.toHaveBeenCalled();

    withColumn = 70;
    window.dispatchEvent(new Event("resize"));
    expect(shown()).toBe(true);

    published.destroy();
    bar.remove();
  });
});
