import { describe, expect, it } from "vitest";
import { type CardTabFacts, cardTabs } from "../../src/client/panels/console-card-tabs";

const texts = (facts: Partial<CardTabFacts>) =>
  cardTabs({
    annotation: {},
    waitingTitle: null,
    unsent: false,
    replyCount: 0,
    threadShown: true,
    ...facts,
  }).map((tab) => tab.text);

describe("the tabs on a Console card", () => {
  it("has none on a plain card", () => {
    expect(texts({})).toEqual([]);
  });

  it("puts what needs the reader first", () => {
    expect(
      texts({
        annotation: { heldInSolo: true, editedAt: 1 },
        unsent: true,
        waitingTitle: "Waiting for your AI",
        replyCount: 1,
        threadShown: false,
      }),
    ).toEqual(["Not saved", "Held", "Waiting", "Edited", "1 reply"]);
  });

  it("leaves the replies to the thread's own toggle where that shows", () => {
    expect(texts({ replyCount: 2 })).toEqual([]);
    expect(texts({ replyCount: 2, threadShown: false })).toEqual(["2 replies"]);
  });

  it("is read aloud only for the count, which a short card says nowhere else", () => {
    const tabs = cardTabs({
      annotation: { heldInSolo: true },
      waitingTitle: null,
      unsent: false,
      replyCount: 3,
      threadShown: false,
    });
    expect(tabs.map((tab) => tab.echo)).toEqual([true, false]);
  });
});
