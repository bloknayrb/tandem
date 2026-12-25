/**
 * #2665: the owner mark (and its tag) is part of a tab's chrome, so the
 * adaptive floor effect in DocumentTabs must re-measure when the owner state
 * changes, not only when names, the active tab or renaming change. happy-dom
 * has no layout, so what is pinned is that the measurement re-runs.
 */

import { cleanup, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { OpenTab } from "../../src/client/types";
import type { OwnershipSummary, PublishedOwnerFields } from "../../src/shared/ownership-published";

const measure = vi.hoisted(() => vi.fn(() => 142));
vi.mock("../../src/client/tabs/tab-floor.js", async (orig) => ({
  ...(await orig<typeof import("../../src/client/tabs/tab-floor.js")>()),
  measureTabFloor: measure,
}));

const { default: DocumentTabs } = await import("../../src/client/tabs/DocumentTabs.svelte");

function makeTab(id: string): OpenTab {
  return {
    id,
    fileName: `${id}.md`,
    filePath: `/tmp/${id}.md`,
    format: "md",
    readOnly: false,
    source: "file",
    ydoc: new Y.Doc(),
    provider: {} as unknown as OpenTab["provider"],
  };
}

const SUMMARY: OwnershipSummary = {
  tandemPresent: true,
  tandemRunning: true,
  tandemStartable: true,
  notPresentReason: null,
  otherAiAttached: true,
  connectedClient: null,
  chatWaiting: false,
  chatStale: false,
};

const term = (label: string): PublishedOwnerFields => ({
  owner: { label, displayKind: "terminal", kind: "opened" },
  stale: null,
  hint: null,
  waitingSince: null,
});

async function settle() {
  await tick();
  await tick();
}

beforeEach(() => {
  // biome-ignore lint/suspicious/noExplicitAny: test stub (happy-dom lacks the Web Animations API)
  (Element.prototype as any).animate = () => ({ cancel() {}, onfinish: null, effect: null });
  // biome-ignore lint/suspicious/noExplicitAny: test stub
  (Element.prototype as any).getAnimations = () => [];
});

afterEach(() => {
  cleanup();
  measure.mockClear();
});

describe("the adaptive floor and the owner mark (#2665)", () => {
  it("re-measures when a tag appears, and when the owner summary changes", async () => {
    const tabs = [makeTab("a"), makeTab("b")];
    const base = {
      tabs,
      activeTabId: "a",
      onTabSwitch: vi.fn(),
      onTabClose: vi.fn(),
      uniformTabWidth: false,
    };
    const one = new Map([["a", term("owner-k7qx")]]);
    const two = new Map([
      ["a", term("owner-k7qx")],
      ["b", term("owner-m2ab")],
    ]);
    // A `$state` props object, mutated one key at a time: `rerender` re-sets
    // every prop and re-runs the effect whatever changed, so it cannot tell.
    const props = $state({ ...base, ownerFields: one, ownershipSummary: SUMMARY });
    render(DocumentTabs, { props });
    await settle();
    const first = measure.mock.calls.length;
    expect(first).toBeGreaterThan(0);

    // Control: an unrelated prop change does not re-measure.
    props.onTabClose = vi.fn();
    await settle();
    expect(measure.mock.calls.length, "the control re-measured").toBe(first);

    // A second terminal holds b: both marks gain a tag and widen.
    props.ownerFields = two;
    await settle();
    const second = measure.mock.calls.length;
    expect(second, "the floor ignored the owner fields").toBeGreaterThan(first);

    props.ownershipSummary = { ...SUMMARY, otherAiAttached: false };
    await settle();
    expect(measure.mock.calls.length, "the floor ignored the owner summary").toBeGreaterThan(
      second,
    );
  });
});
