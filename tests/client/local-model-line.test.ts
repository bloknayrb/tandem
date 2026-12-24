/**
 * The line above the chat box must follow the chat setting (#2778): it said
 * "No AI will answer" while a local model was answering.
 */
import { describe, expect, it } from "vitest";
import {
  type ChatAnswererReadStatus,
  type LocalModelReadState,
  localChatSettingFor,
} from "../../src/client/hooks/useChatAnswerer.svelte";
import { REMEDY_SECTION, withLocalModel } from "../../src/client/ownership/local-model-line";
import {
  type ComposerLine,
  NO_AI_TEXT,
  noAiBindFailedText,
} from "../../src/client/ownership/owner-view";
import type { ChatAnswerer } from "../../src/shared/models/contract";

const NONE: ComposerLine = { kind: "none", text: NO_AI_TEXT, remedy: "settings" };
const START: ComposerLine = { kind: "none", text: NO_AI_TEXT, remedy: "start" };
const BIND_FAILED: ComposerLine = {
  kind: "none",
  text: noAiBindFailedText(),
  remedy: "settings",
};
const WILL_START: ComposerLine = { kind: "to", text: "→ Tandem's Claude (will start)" };
const EVERY_LINE = [NONE, START, BIND_FAILED, WILL_START];

const read = (
  answerer: ChatAnswerer,
  localModelState: LocalModelReadState = "usable",
  status: ChatAnswererReadStatus = "known",
) => ({ status, answerer, localModelState });

/** Not held, licence fine, a document open, unless a case says otherwise. */
const lineFor = (
  line: ComposerLine | null,
  r: ReturnType<typeof read>,
  { held = false, aiOff = false, hasDocument = true } = {},
) => withLocalModel(line, r, localChatSettingFor(r, held), aiOff, hasDocument);

describe("chat set to the local model", () => {
  it.each(EVERY_LINE)("names the local model instead of $text", (line) => {
    for (const state of ["usable", "threw"] as const) {
      expect(lineFor(line, read("local", state))).toEqual({
        kind: "to",
        text: "→ Your local model",
      });
    }
  });

  it.each(["none", "no-default-chosen", "endpoint-rejected", "no-endpoint"] as const)(
    "says it can't be used, and opens the chat setting, when it is %s",
    (state) => {
      expect(lineFor(WILL_START, read("local", state))).toEqual({
        kind: "none",
        text: "No AI will answer — your local model can't be used (see Settings)",
        remedy: "chat-answerer",
      });
    },
  );

  // The server answers "open a document" before it looks at the model.
  it.each(["usable", "no-default-chosen"] as const)(
    "asks for a document when none is open, with no button (%s)",
    (state) => {
      const line = lineFor(NONE, read("local", state), { hasDocument: false });
      expect(line).toEqual({
        kind: "none",
        text: "Open a document first. Your local model answers about an open document.",
      });
    },
  );
});

describe("chat set to the connected assistant", () => {
  it("points at the chat setting when a usable local model is not chosen", () => {
    expect(lineFor(NONE, read("claude"))).toEqual({
      kind: "none",
      text: "No AI will answer — chat is not set to your local model",
      remedy: "chat-answerer",
    });
  });

  it("keeps the line when there is no usable local model, or another remedy", () => {
    for (const line of EVERY_LINE) expect(lineFor(line, read("claude", "none"))).toBe(line);
    for (const line of [START, BIND_FAILED, WILL_START]) {
      expect(lineFor(line, read("claude"))).toBe(line);
    }
  });
});

describe("the chat setting is not known", () => {
  const unknown = ["pending", "refused", "unreadable", "failed", "unavailable"] as const;

  it.each(unknown)("%s, with the launcher held for the local model: names it", (status) => {
    expect(lineFor(NONE, read("claude", "none", status), { held: true })?.text).toBe(
      "→ Your local model",
    );
  });

  it("shows nothing while the first answer is on its way", () => {
    for (const line of EVERY_LINE) {
      expect(lineFor(line, read("claude", "none", "pending"))).toBeNull();
    }
  });

  it.each(["refused", "unreadable", "failed"] as const)(
    "%s: says it couldn't check, never that no AI will answer",
    (status) => {
      const r = read("claude", "none", status);
      const text = "Tandem couldn't check who answers chat";
      expect(lineFor(NONE, r)).toEqual({ kind: "none", text, remedy: "chat-answerer" });
      expect(lineFor(BIND_FAILED, r)).toEqual({ kind: "none", text, remedy: "chat-answerer" });
      expect(lineFor(START, r)).toEqual({ kind: "none", text, remedy: "start" });
    },
  );

  it("keeps a line that names a session when the setting can't be read", () => {
    expect(lineFor(WILL_START, read("claude", "none", "failed"))).toBe(WILL_START);
  });

  it("a server without local models keeps the line", () => {
    expect(lineFor(NONE, read("claude", "none", "unavailable"))).toBe(NONE);
  });
});

it("each button that opens Settings lands on the section that can help", () => {
  expect(REMEDY_SECTION).toEqual({ settings: "connect-app", "chat-answerer": "chat-answerer" });
});

it("changes nothing while the licence refuses AI, or while ownership shows no line", () => {
  expect(lineFor(NONE, read("local"), { aiOff: true })).toBe(NONE);
  expect(lineFor(null, read("local"))).toBeNull();
});
