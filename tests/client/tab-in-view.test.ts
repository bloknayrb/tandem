import { describe, expect, it } from "vitest";
import { tabShowedAt } from "../../src/client/tabs/tab-in-view";

describe("tabShowedAt", () => {
  const at = (left: number, right: number) =>
    ({ getBoundingClientRect: () => ({ left, right }) }) as Element;
  const strip = at(100, 300);
  it("counts a tab that was partly or fully inside the strip", () => {
    expect(tabShowedAt(strip, at(250, 390), 300)).toBe(true);
    expect(tabShowedAt(strip, at(350, 490), 300)).toBe(true);
  });
  it("rejects a tab scrolled off either end, or missing", () => {
    expect(tabShowedAt(strip, at(400, 540), 300)).toBe(false);
    expect(tabShowedAt(strip, at(-60, 100), 300)).toBe(false);
    expect(tabShowedAt(strip, undefined, 300)).toBe(false);
  });
});
