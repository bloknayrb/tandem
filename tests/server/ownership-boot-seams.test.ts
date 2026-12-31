/**
 * The start-up check on ownership's wiring (tech-debt plan D2, its last part).
 *
 * Each seam in `src/server/ownership/seams.ts` has a harmless default, so a
 * wiring line dropped from `src/server/index.ts` would fail silently, and no
 * unit test would notice: tests wire their own seams. `assertOwnershipSeamsWired`
 * makes it a named failure at start-up. This file holds the check to its list,
 * and the list to the setters.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setOwnSpawnSource } from "../../src/server/ownership/lifecycle.js";
import {
  assertOwnershipSeamsWired,
  BOOT_SEAMS,
  OwnershipWiringError,
  setDeliveryRoundOpener,
  setLauncherFactsSource,
  setOldestWaitingProbe,
  setOpenDocumentIdsSource,
  setOwnershipChatPublishSink,
  setOwnershipChatSide,
  setOwnershipFrameSink,
  setOwnershipInboxHandover,
  setOwnershipPublishSink,
  setOwnershipSeqSource,
  setRequestWakeSink,
  setStartOrWakeSink,
  setTandemPresenceSource,
  setWaitingProbe,
} from "../../src/server/ownership/seams.js";
import { resetOwnershipForTests } from "../../src/server/ownership/test-seams.js";
import { SRC_FILES, stripComments } from "../helpers/src-tree.js";

type Seam = (typeof BOOT_SEAMS)[number];

/** Each boot seam's setter, called with something harmless. The table lives
 * here and not in `src`: source pins count the setters' names there. */
const WIRE: Record<Seam, () => void> = {
  "sequence source": () => setOwnershipSeqSource(() => 0),
  "inbox handover": () => setOwnershipInboxHandover(() => {}),
  "waiting probe": () => setWaitingProbe(() => false),
  presence: () => setTandemPresenceSource(() => false),
  "start-or-wake sink": () => setStartOrWakeSink(() => {}),
  "wake request sink": () => setRequestWakeSink(() => {}),
  "launcher facts": () => setLauncherFactsSource(() => undefined),
  "own spawn": () =>
    setOwnSpawnSource(
      () => null,
      () => false,
    ),
  "frame sink": () => setOwnershipFrameSink(() => {}),
  "open documents": () => setOpenDocumentIdsSource(() => []),
  "chat side": () => setOwnershipChatSide({} as Parameters<typeof setOwnershipChatSide>[0]),
  "round opener": () => setDeliveryRoundOpener(() => {}),
  "oldest waiting probe": () => setOldestWaitingProbe(() => null),
  "publish sink": () => setOwnershipPublishSink(() => {}),
  "chat publish sink": () => setOwnershipChatPublishSink(() => {}),
};
/** The setter that records each seam. Written out, and held to seams.ts by
 * a test below. */
const SETTER: Record<Seam, string> = {
  "sequence source": "setOwnershipSeqSource",
  "inbox handover": "setOwnershipInboxHandover",
  "waiting probe": "setWaitingProbe",
  presence: "setTandemPresenceSource",
  "start-or-wake sink": "setStartOrWakeSink",
  "wake request sink": "setRequestWakeSink",
  "launcher facts": "setLauncherFactsSource",
  "own spawn": "setOwnSpawnSource",
  "frame sink": "setOwnershipFrameSink",
  "open documents": "setOpenDocumentIdsSource",
  "chat side": "setOwnershipChatSide",
  "round opener": "setDeliveryRoundOpener",
  "oldest waiting probe": "setOldestWaitingProbe",
  "publish sink": "setOwnershipPublishSink",
  "chat publish sink": "setOwnershipChatPublishSink",
};
const setterOf = (seam: Seam): string => SETTER[seam];

const wireAllBut = (left: Seam | null) => {
  for (const seam of BOOT_SEAMS) if (seam !== left) WIRE[seam]();
};
const message = (missing: readonly string[]) =>
  `Ownership seams not wired at start-up: ${missing.join(", ")}`;

beforeEach(() => resetOwnershipForTests());
afterEach(() => resetOwnershipForTests());

describe("assertOwnershipSeamsWired", () => {
  it("unwired, it names every boot seam", () => {
    expect(() => assertOwnershipSeamsWired()).toThrow(message(BOOT_SEAMS));
    // The class is what start-up's failure handler keys on (listen-failure.ts).
    expect(() => assertOwnershipSeamsWired()).toThrow(OwnershipWiringError);
  });

  it("all wired, it passes", () => {
    wireAllBut(null);
    expect(() => assertOwnershipSeamsWired()).not.toThrow();
  });

  it.each(BOOT_SEAMS)("only '%s' left out: it names that one", (seam) => {
    wireAllBut(seam);
    expect(() => assertOwnershipSeamsWired()).toThrow(message([seam]));
  });

  it("the own spawn cleared again counts as unwired", () => {
    wireAllBut(null);
    setOwnSpawnSource(undefined);
    expect(() => assertOwnershipSeamsWired()).toThrow(message(["own spawn"]));
  });

  it("a reset unwires everything", () => {
    wireAllBut(null);
    resetOwnershipForTests();
    expect(() => assertOwnershipSeamsWired()).toThrow(message(BOOT_SEAMS));
  });
});

describe("the list is the setters, and start-up runs the check", () => {
  const seams = stripComments(SRC_FILES.get("src/server/ownership/seams.ts") as string);
  const index = stripComments(SRC_FILES.get("src/server/index.ts") as string);

  it("every setter in seams.ts is a boot seam, the transport view, or a test hook", () => {
    const setters = [...seams.matchAll(/^export function (set\w+)\(/gm)].map((m) => m[1]);
    const boot = BOOT_SEAMS.map(setterOf);
    expect(boot.every((name) => name.startsWith("set"))).toBe(true);
    expect(new Set(boot).size).toBe(BOOT_SEAMS.length);
    // `setOwnSpawnSource` is the one boot setter outside seams.ts (it also
    // names a teardown listener of a later layer); it stores through
    // `storeOwnSpawnSource`, where its seam is recorded.
    expect(setters.filter((name) => !name.endsWith("ForTests")).sort()).toEqual(
      [...boot.filter((name) => name !== "setOwnSpawnSource"), "setTransportView"].sort(),
    );
    expect(seams).toMatch(/if \(source === undefined\) wired\.delete\("own spawn"\);/);
  });

  it("a seam is recorded once, by its own setter", () => {
    const recorded = [...seams.matchAll(/wired\.add\("([^"]+)"\)/g)].map((m) => m[1]);
    expect(recorded.sort()).toEqual([...BOOT_SEAMS].sort());
    for (const seam of BOOT_SEAMS) {
      const holder = seam === "own spawn" ? "storeOwnSpawnSource" : setterOf(seam);
      const start = seams.indexOf(`export function ${holder}(`);
      expect(start, holder).toBeGreaterThan(-1);
      const body = seams.slice(start, seams.indexOf("\n}\n", start));
      expect(body, holder).toContain(`wired.add("${seam}")`);
    }
    // The one boot setter outside seams.ts stores through the function above.
    const lifecycle = stripComments(SRC_FILES.get("src/server/ownership/lifecycle.ts") as string);
    const at = lifecycle.indexOf("export function setOwnSpawnSource(");
    expect(lifecycle.slice(at, lifecycle.indexOf("\n}\n", at))).toContain("storeOwnSpawnSource(");
  });

  it("index.ts runs the check once, after the last wiring call and before the transport branch", () => {
    const check = "assertOwnershipSeamsWired();";
    expect(index.split(check)).toHaveLength(2);
    const at = index.indexOf(check);
    const direct = BOOT_SEAMS.map(setterOf).filter((name) => index.includes(`  ${name}(`));
    // Ten wired by index.ts itself; the other five by `installAgentSeam`.
    expect(direct).toHaveLength(10);
    for (const call of [...direct.map((name) => `  ${name}(`), "acpServer.installAgentSeam();"]) {
      const wiredAt = index.indexOf(call);
      expect(wiredAt, call).toBeGreaterThan(-1);
      expect(wiredAt, call).toBeLessThan(at);
    }
    const httpBranch = index.indexOf('if (transportMode === "http") {', at);
    expect(httpBranch).toBeGreaterThan(at);
    expect(index.slice(at, httpBranch)).not.toMatch(/\breturn\b/);
  });

  it("installAgentSeam wires the five agent seams, unconditionally", () => {
    const agentSeam = stripComments(SRC_FILES.get("src/server/acp/agent-seam.ts") as string);
    const start = agentSeam.indexOf("export function installAgentSeam(): void {");
    const body = agentSeam.slice(start, agentSeam.indexOf("\n}\n", start));
    const five = BOOT_SEAMS.map(setterOf).filter((name) => !index.includes(`  ${name}(`));
    expect(five.sort()).toEqual(
      [
        "setLauncherFactsSource",
        "setOwnSpawnSource",
        "setRequestWakeSink",
        "setStartOrWakeSink",
        "setTandemPresenceSource",
      ].sort(),
    );
    for (const name of five) expect(body, name).toContain(`\n  ${name}(`);
    // Each is a statement of the function's own body, with no branch or
    // early return among them (the callbacks they pass may branch).
    expect(body).not.toMatch(/\n {2}(if|return|for|while|try|switch)\b/);
  });
});
