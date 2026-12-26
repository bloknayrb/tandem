// @vitest-environment happy-dom
/** #1134: a comment the server hasn't received says so, and closing the window asks first. */
import { render } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  allChangesReceived,
  hasUnsentChanges,
  isAnnotationUnsent,
  trackUnsentChanges,
} from "../../src/client/hooks/unsent-changes.svelte.js";
import AnnotationCardHeader from "../../src/client/panels/AnnotationCardHeader.svelte";
import { warnBeforeUnload } from "../../src/client/utils/warn-before-unload.js";
import {
  Y_MAP_ANNOTATIONS,
  Y_MAP_AWARENESS,
  Y_MAP_CHAT,
  Y_MAP_DIRTY,
  Y_MAP_DOCUMENT_META,
} from "../../src/shared/constants.js";
import { withBrowser, withInternal } from "../../src/shared/origins.js";
import { makeAnnotation } from "../helpers/ydoc-factory.js";

const docs: Y.Doc[] = [];
afterEach(() => {
  for (const doc of docs.splice(0)) doc.destroy();
});

function tracked(isScratchpad = false) {
  const ydoc = new Y.Doc();
  docs.push(ydoc);
  const fns = new Map<string, (e: never) => void>();
  trackUnsentChanges(
    ydoc,
    { on: (event: string, fn: (e: never) => void) => fns.set(event, fn) },
    isScratchpad,
  );
  const annotations = ydoc.getMap(Y_MAP_ANNOTATIONS);
  return {
    ydoc,
    status: (status: string) => fns.get("status")?.({ status } as never),
    unsynced: (number: number) => fns.get("unsyncedChanges")?.({ number } as never),
    comment: (id: string) => withBrowser(ydoc, () => annotations.set(id, { id })),
    remove: (id: string) => withBrowser(ydoc, () => annotations.delete(id)),
    type: () =>
      withBrowser(ydoc, () =>
        ydoc.getXmlFragment("default").insert(0, [new Y.XmlElement("paragraph")]),
      ),
  };
}

function closing(): Event {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event;
}

describe("unsent changes", () => {
  it("counts text a lost server had received but not saved", () => {
    const doc = tracked();
    const scratchpad = tracked(true);
    const dirty = (ydoc: Y.Doc, value: boolean) =>
      withInternal(ydoc, () => ydoc.getMap(Y_MAP_DOCUMENT_META).set(Y_MAP_DIRTY, value));
    dirty(doc.ydoc, true);
    dirty(scratchpad.ydoc, true);
    expect(hasUnsentChanges()).toBe(false);
    expect(allChangesReceived()).toBe(true);
    doc.status("disconnected");
    scratchpad.status("disconnected");
    expect(hasUnsentChanges()).toBe(true);
    expect(allChangesReceived()).toBe(false);
    dirty(doc.ydoc, false);
    expect(hasUnsentChanges()).toBe(false);
  });

  it("says nothing while connected, however slow the answer", () => {
    const doc = tracked();
    doc.status("connected");
    doc.comment("a");
    doc.type();
    expect(isAnnotationUnsent("a")).toBe(false);
    expect(hasUnsentChanges()).toBe(false);
  });

  it("counts a document that was unsaved before it was followed", () => {
    const ydoc = new Y.Doc();
    docs.push(ydoc);
    withInternal(ydoc, () => ydoc.getMap(Y_MAP_DOCUMENT_META).set(Y_MAP_DIRTY, true));
    const fns = new Map<string, (e: never) => void>();
    trackUnsentChanges(ydoc, { on: (event: string, fn: (e: never) => void) => fns.set(event, fn) });
    fns.get("status")?.({ status: "disconnected" } as never);
    expect(hasUnsentChanges()).toBe(true);
  });

  it("marks a comment written while down until the server has it, not just until it answers", () => {
    const doc = tracked();
    doc.status("disconnected");
    doc.comment("a");
    expect(isAnnotationUnsent("a")).toBe(true);
    // A restarted server that refuses this window reports exactly this.
    doc.status("connected");
    doc.unsynced(1);
    expect(isAnnotationUnsent("a")).toBe(true);
    doc.unsynced(0);
    expect(isAnnotationUnsent("a")).toBe(false);
    expect(hasUnsentChanges()).toBe(false);
  });

  it("marks one still on its way when the connection drops", () => {
    const doc = tracked();
    doc.status("connected");
    doc.comment("a");
    doc.status("disconnected");
    expect(isAnnotationUnsent("a")).toBe(true);
  });

  it("leaves what the server sent, and other documents, alone", () => {
    const doc = tracked();
    const other = tracked();
    const source = new Y.Doc();
    docs.push(source);
    withBrowser(source, () => source.getMap(Y_MAP_ANNOTATIONS).set("a", { id: "a" }));
    doc.status("disconnected");
    Y.applyUpdate(doc.ydoc, Y.encodeStateAsUpdate(source));
    other.comment("b");
    expect(isAnnotationUnsent("a")).toBe(false);
    expect(isAnnotationUnsent("b")).toBe(false);
  });

  it("counts typed text and a deletion as something to lose, but not a moved cursor", () => {
    const doc = tracked();
    doc.status("disconnected");
    withBrowser(doc.ydoc, () => doc.ydoc.getMap(Y_MAP_AWARENESS).set("x", 1));
    expect(hasUnsentChanges()).toBe(false);
    doc.type();
    expect(hasUnsentChanges()).toBe(true);
    doc.unsynced(0);
    doc.comment("a");
    doc.status("disconnected");
    doc.unsynced(0);
    doc.status("disconnected");
    doc.remove("a");
    expect(isAnnotationUnsent("a")).toBe(false);
    expect(hasUnsentChanges()).toBe(true);
  });

  it("counts a chat message sent while down", () => {
    const control = tracked();
    control.status("disconnected");
    withBrowser(control.ydoc, () => control.ydoc.getMap(Y_MAP_CHAT).set("m", { id: "m" }));
    expect(hasUnsentChanges()).toBe(true);
  });

  it("forgets a document that is gone", () => {
    const doc = tracked();
    doc.status("disconnected");
    doc.comment("a");
    doc.ydoc.destroy();
    expect(isAnnotationUnsent("a")).toBe(false);
    expect(hasUnsentChanges()).toBe(false);
  });

  it("asks before the window closes, only while something would be lost", () => {
    const stop = warnBeforeUnload(hasUnsentChanges);
    const doc = tracked();
    doc.status("disconnected");
    expect(closing().defaultPrevented).toBe(false);
    doc.comment("a");
    expect(closing().defaultPrevented).toBe(true);
    stop();
    expect(closing().defaultPrevented).toBe(false);
  });

  it("shows and clears the mark on the card", () => {
    const doc = tracked();
    const { queryByTestId } = render(AnnotationCardHeader, {
      annotation: makeAnnotation({ id: "a", author: "user" }),
      isPending: true,
      isEditing: false,
      canEdit: false,
      onEnterEdit: () => {},
    });
    const pill = () => queryByTestId("annotation-unsaved-pill-a");
    expect(pill()).toBeNull();
    doc.status("disconnected");
    doc.comment("a");
    flushSync();
    expect(pill()?.textContent?.trim()).toBe("Not saved yet");
    doc.unsynced(0);
    flushSync();
    expect(pill()).toBeNull();
  });
});
