import { describe, expect, it } from "vitest";
import { CLIPBOARD_PAYLOADS } from "../helpers/clipboard-payloads";
import { caretAt, editorFor, paste, saved } from "./clipboard-harness";

/** Real programs' clipboards, through the production paste path, as the saved file. */
describe("pasting from other programs into a Markdown file", () => {
  it.each(CLIPBOARD_PAYLOADS)("$name", ({ into, at, md, ...clip }) => {
    const editor = editorFor("md", into);
    caretAt(editor, at);
    // happy-dom moves a `<col>` in front of its table, which no browser does. The
    // E2E spec pastes the whole of it.
    clip.html = clip.html?.replace(/<col [^>]*>/g, "");
    paste(editor, clip);
    expect(saved(editor)).toBe(md);
  });
});
