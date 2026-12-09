import { describe, expect, it } from "vitest";
import {
  type ActivityView,
  attributeActivity,
  statusSuffixText,
  workingPillText,
} from "../../../src/client/status/attributed-activity";
import type { PresenceBy, PublishedOwnerFields } from "../../../src/shared/ownership-published";

/**
 * #2167 (Bryan, 2026-12-08: "The document's owner, named"): a document's
 * activity shows only from its published holder, or from whoever wrote it on
 * an unowned document, named as the tab badge names it.
 */

const TERM: PresenceBy = { label: "owner-k7qx", displayKind: "terminal" };
const OTHER: PresenceBy = { label: "owner-zz01", displayKind: "Claude Desktop" };
const TANDEM: PresenceBy = { label: "owner-tndm", displayKind: "Tandem's Claude" };

function heldBy(owner: PresenceBy | null): PublishedOwnerFields {
  return {
    owner: owner && { ...owner, kind: "claimed" },
    stale: null,
    hint: null,
    waitingSince: null,
  };
}

const working = (by?: PresenceBy) => ({
  tool: "tandem_edit",
  startedAt: 1,
  token: 1,
  ...(by ? { by } : {}),
});

describe("attributeActivity", () => {
  it("ownership off (no owner fields): everything passes through, unnamed", () => {
    const a = attributeActivity(
      { status: "s", active: true, working: working(), by: undefined },
      undefined,
    );
    expect(a).toEqual({
      status: "s",
      active: true,
      statusBy: null,
      focus: true,
      working: working(),
      workingBy: null,
    });
  });

  it("no owner fields but a stamp (a lit tab not yet published): shown, named from the stamp", () => {
    const a = attributeActivity({ status: "s", active: true, by: OTHER }, undefined);
    expect(a.statusBy).toBe("Claude Desktop owner-zz01");
    expect(a.status).toBe("s");
  });

  it("the holder's own activity shows, named as the badge names it", () => {
    const a = attributeActivity(
      { status: "s", active: true, by: TERM, working: working(TERM) },
      heldBy(TERM),
    );
    expect(a.status).toBe("s");
    expect(a.active).toBe(true);
    expect(a.focus).toBe(true);
    expect(a.statusBy).toBe("terminal owner-k7qx");
    expect(a.working?.tool).toBe("tandem_edit");
    expect(a.workingBy).toBe("terminal owner-k7qx");
  });

  it("another session's activity on a held document is hidden, field by field", () => {
    const a = attributeActivity(
      { status: "s", active: true, by: OTHER, working: working(TERM) },
      heldBy(TERM),
    );
    expect(a).toMatchObject({ status: null, active: false, statusBy: null, focus: false });
    expect(a.workingBy).toBe("terminal owner-k7qx");
    const b = attributeActivity(
      { status: "s", active: true, by: TERM, working: working(OTHER) },
      heldBy(TERM),
    );
    expect(b.status).toBe("s");
    expect(b).toMatchObject({ working: null, workingBy: null });
  });

  it("an unowned document shows whoever wrote it, named", () => {
    const a = attributeActivity({ status: "s", active: true, by: OTHER }, heldBy(null));
    expect(a.statusBy).toBe("Claude Desktop owner-zz01");
    expect(a.focus).toBe(true);
  });

  it("Tandem's Claude is named alone", () => {
    const a = attributeActivity({ status: "s", active: true, by: TANDEM }, heldBy(TANDEM));
    expect(a.statusBy).toBe("Tandem's Claude");
  });

  it("with ownership on, a missing or malformed stamp shows nothing", () => {
    for (const by of [
      undefined,
      { label: "", displayKind: "terminal" },
      { label: "owner-k7qx", displayKind: "a forged kind" },
    ]) {
      const a = attributeActivity(
        {
          status: "s",
          active: true,
          by: by as PresenceBy | undefined,
          working: working(by as PresenceBy),
        },
        heldBy(null),
      );
      expect(a).toMatchObject({ status: null, active: false, focus: false, working: null });
    }
  });

  it("no awareness record at all reads as idle", () => {
    expect(attributeActivity(null, heldBy(TERM))).toMatchObject({
      status: null,
      active: false,
      working: null,
    });
  });
});

const connected: ActivityView = {
  canAnimate: true,
  pulse: null,
  ownActivity: null,
  localChat: null,
};
const tandemIdle: ActivityView = {
  canAnimate: true,
  pulse: false,
  ownActivity: null,
  localChat: null,
};
const tandemBusy: ActivityView = {
  canAnimate: true,
  pulse: true,
  ownActivity: "working",
  localChat: null,
};

describe("workingPillText", () => {
  it("names the holder, or falls back unattributed", () => {
    expect(workingPillText(connected, "tandem_edit", "terminal owner-k7qx", "Claude")).toBe(
      "terminal owner-k7qx is editing",
    );
    expect(workingPillText(connected, "tandem_edit", null, "Claude")).toBe("Claude is editing");
    expect(workingPillText(connected, null, "terminal owner-k7qx", "Claude")).toBeNull();
    expect(
      workingPillText({ ...connected, canAnimate: false }, "tandem_edit", null, "Claude"),
    ).toBeNull();
  });

  it("beside Tandem's Claude: its own turn wins, another holder's marker shows named", () => {
    expect(workingPillText(tandemBusy, "tandem_edit", "terminal owner-k7qx", "Claude")).toBe(
      "Tandem's Claude is working",
    );
    expect(workingPillText(tandemIdle, "tandem_edit", "terminal owner-k7qx", "Claude")).toBe(
      "terminal owner-k7qx is editing",
    );
    expect(workingPillText(tandemIdle, "tandem_edit", "Tandem's Claude", "Claude")).toBeNull();
    expect(workingPillText(tandemIdle, "tandem_edit", null, "Claude")).toBeNull();
  });

  it("a non-live override view (restarting, stale, standby, AI off) shows no named marker", () => {
    expect(
      workingPillText(
        { ...tandemIdle, canAnimate: false },
        "tandem_edit",
        "terminal owner-k7qx",
        "Claude",
      ),
    ).toBeNull();
  });
});

describe("statusSuffixText", () => {
  it("names an attributed status, keeps today's text unattributed", () => {
    expect(statusSuffixText(connected, "reading", "terminal owner-k7qx")).toBe(
      " · terminal owner-k7qx: reading",
    );
    expect(statusSuffixText(connected, "reading", null)).toBe(" · reading");
    expect(statusSuffixText({ ...connected, localChat: "local" }, "reading", null)).toBe(
      " · Claude: reading",
    );
    expect(statusSuffixText(connected, null, "terminal owner-k7qx")).toBeNull();
  });

  it("beside Tandem's Claude: only another named holder's status shows", () => {
    expect(statusSuffixText(tandemIdle, "reading", "terminal owner-k7qx")).toBe(
      " · terminal owner-k7qx: reading",
    );
    expect(statusSuffixText(tandemIdle, "reading", "Tandem's Claude")).toBeNull();
    expect(statusSuffixText(tandemIdle, "reading", null)).toBeNull();
  });
});
