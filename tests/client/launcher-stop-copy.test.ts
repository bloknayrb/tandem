import { describe, expect, it } from "vitest";
import { remedySection } from "../../src/client/status/ai-cta.js";
import { connectionLabel } from "../../src/client/status/connection-label.js";
import { countHeldInSolo } from "../../src/client/status/held-count.js";
import {
  actionsUncheckedText,
  startRefusedText,
  withUncheckedNote,
} from "../../src/client/status/launcher-stop-copy.js";
import type { AiIndicatorView } from "../../src/client/status/status-ai-view.js";
import type { Annotation, AnnotationReply } from "../../src/shared/types.js";

const view = (dataState: string) =>
  ({ dataState, title: "Title.", ariaLabel: "Label." }) as unknown as AiIndicatorView;

describe("what Tandem says when Claude Code stopped or limited its Claude", () => {
  it("adds the note to Tandem's own running Claude only", () => {
    expect(withUncheckedNote(view("tandem-claude"), "no-check")?.title).toMatch(
      /^Title\. .*safety-checked/,
    );
    const other = view("live");
    expect(withUncheckedNote(other, "no-check")).toBe(other);
    const plain = view("tandem-claude");
    expect(withUncheckedNote(plain, null)).toBe(plain);
    expect(withUncheckedNote(null, "no-check")).toBeNull();
  });

  it("does not say it can't edit while the user lets it", () => {
    expect(actionsUncheckedText("no-check", false)).toContain("can't open, edit or save");
    const skipping = actionsUncheckedText("no-check", true);
    expect(skipping).toContain("can still edit and save");
    expect(skipping).toContain("can't open others");
  });

  it("a refusal with no reason still says what to do", () => {
    expect(startRefusedText(null)).toBe(startRefusedText("other"));
    expect(startRefusedText(null)).toContain("run claude");
  });
});

describe("remedySection", () => {
  it.each([
    ["account-choice", "tandem-claude"],
    ["start-refused", "tandem-claude"],
    ["restart", "connect-app"],
    ["connect", "connect-app"],
    [null, "connect-app"],
  ] as const)("%s is settled in %s", (remedy, section) => {
    expect(remedySection(remedy)).toBe(section);
  });
});

describe("connectionLabel", () => {
  it.each([
    ["connected", true, 3, 9, "Synced"],
    ["connecting", false, 0, 0, "Connecting…"],
    ["connecting", true, 2, 0, "Reconnecting… (attempt 2)"],
    ["connecting", true, 2, 7, "Reconnecting… (attempt 2, 7s)"],
    ["disconnected", true, 2, 7, "Disconnected — check that the server is running"],
  ] as const)("%s, connected before: %s, %s attempts, %ss", (status, ever, tries, secs, label) => {
    expect(connectionLabel(status, ever, tries, secs)).toBe(label);
  });
});

describe("countHeldInSolo", () => {
  it("counts held comments and held replies on comments, not replies on notes", () => {
    const row = (id: string, type: string, heldInSolo?: boolean) =>
      ({ id, type, heldInSolo }) as unknown as Annotation;
    const reply = (heldInSolo?: boolean) => ({ heldInSolo }) as unknown as AnnotationReply;
    const replies = new Map([
      ["a", [reply(true), reply()]],
      ["n", [reply(true)]],
    ]);
    const rows = [row("a", "comment", true), row("b", "comment"), row("n", "note")];
    expect(countHeldInSolo(rows, replies)).toBe(2);
  });
});
